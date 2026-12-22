import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseImportedProfiles } from './profileImport';

const SAMPLE_CONFIG_JSON = JSON.stringify({
  version: 1,
  generatedAt: '2026-12-22T09:18:52.415Z',
  ears: {
    LEFT: {
      ear: 'LEFT',
      sourceTestId: '92e708e1-f319-4d9e-a87f-25b52c9c9fb8',
      generatedAt: '2026-11-06T10:02:15.329Z',
      audiogram: [
        { frequency: 250, thresholdDbHl: 35, maxLevelTestedDbHl: 35, heardCount: 1 },
        { frequency: 500, thresholdDbHl: 25, maxLevelTestedDbHl: 25, heardCount: 1 },
        { frequency: 1000, thresholdDbHl: 35, maxLevelTestedDbHl: 35, heardCount: 1 },
        { frequency: 2000, thresholdDbHl: 75, maxLevelTestedDbHl: 75, heardCount: 1 },
        { frequency: 4000, thresholdDbHl: 80, maxLevelTestedDbHl: 80, heardCount: 1 },
        { frequency: 8000, thresholdDbHl: null, maxLevelTestedDbHl: 90, heardCount: 0 },
      ],
      ptaDbHl: 53.8,
      grade: { key: 'moderately_severe', label: '中重度听力损失' },
      eqBands: [
        { frequency: 250, gainDb: 12, q: 1.4, type: 'peaking' },
        { frequency: 500, gainDb: 3, q: 1.4, type: 'peaking' },
        { frequency: 1000, gainDb: 5, q: 1.4, type: 'peaking' },
        { frequency: 2000, gainDb: 21.5, q: 1.4, type: 'peaking' },
        { frequency: 4000, gainDb: 17, q: 1.4, type: 'peaking' },
        { frequency: 8000, gainDb: 31, q: 1.4, type: 'peaking' },
      ],
      preGainDb: -6,
      compressor: { thresholdDb: -24, kneeDb: 12, ratio: 2, attackMs: 10, releaseMs: 250 },
      limiter: { thresholdDb: -3, ratio: 20, attackMs: 3, releaseMs: 120 },
    },
    RIGHT: {
      ear: 'RIGHT',
      sourceTestId: 'efa6aa93-dda7-4b29-872e-8d5fa2f72c0a',
      generatedAt: '2026-11-06T10:04:40.446Z',
      audiogram: [
        { frequency: 250, thresholdDbHl: 35, maxLevelTestedDbHl: 35, heardCount: 1 },
        { frequency: 500, thresholdDbHl: 35, maxLevelTestedDbHl: 35, heardCount: 1 },
        { frequency: 1000, thresholdDbHl: 45, maxLevelTestedDbHl: 45, heardCount: 1 },
        { frequency: 2000, thresholdDbHl: 70, maxLevelTestedDbHl: 70, heardCount: 1 },
        { frequency: 4000, thresholdDbHl: 90, maxLevelTestedDbHl: 90, heardCount: 1 },
        { frequency: 8000, thresholdDbHl: 90, maxLevelTestedDbHl: 90, heardCount: 1 },
      ],
      ptaDbHl: 60,
      grade: { key: 'moderately_severe', label: '中重度听力损失' },
      eqBands: [
        { frequency: 250, gainDb: 11, q: 1.4, type: 'peaking' },
        { frequency: 500, gainDb: 7.5, q: 1.4, type: 'peaking' },
        { frequency: 1000, gainDb: 10, q: 1.4, type: 'peaking' },
        { frequency: 2000, gainDb: 17, q: 1.4, type: 'peaking' },
        { frequency: 4000, gainDb: 23, q: 1.4, type: 'peaking' },
        { frequency: 8000, gainDb: 28.5, q: 1.4, type: 'peaking' },
      ],
      preGainDb: -6,
      compressor: { thresholdDb: -24, kneeDb: 12, ratio: 2, attackMs: 10, releaseMs: 250 },
      limiter: { thresholdDb: -3, ratio: 20, attackMs: 3, releaseMs: 120 },
    },
  },
  overallGrade: { key: 'moderately_severe', label: '中重度听力损失' },
  frequencyLowering: {
    enabled: false,
    shiftHz: null,
    fmin: 1600,
    fmax: 8000,
    note: '预留',
  },
  notes: [],
});

describe('parseImportedProfiles（档案 JSON 导入解析）', () => {
  it('正确解析双耳 CompensationConfig JSON 并完整保留各字段', () => {
    const imported = parseImportedProfiles(SAMPLE_CONFIG_JSON);
    assert.equal(imported.length, 1);

    const [profile] = imported;
    assert.equal(profile.left?.ptaDbHl, 53.8);
    assert.equal(profile.left?.grade.key, 'moderately_severe');
    assert.equal(profile.left?.audiogram.find((p) => p.frequency === 8000)?.thresholdDbHl, null);
    assert.equal(profile.left?.eqBands.length, 6);
    assert.equal(profile.left?.preGainDb, -6);

    assert.equal(profile.right?.ptaDbHl, 60);
    assert.equal(profile.right?.eqBands[5].gainDb, 28.5);
  });

  it('支持仅包含单耳的 CompensationConfig JSON', () => {
    const parsed = JSON.parse(SAMPLE_CONFIG_JSON);
    parsed.ears.RIGHT = null;
    const [profile] = parseImportedProfiles(JSON.stringify(parsed));
    assert.ok(profile.left);
    assert.equal(profile.right, null);
  });

  it('支持单份 ProfileRecord 格式并保留档案名称', () => {
    const sample = JSON.parse(SAMPLE_CONFIG_JSON);
    const [profile] = parseImportedProfiles(
      JSON.stringify({
        name: '我的日常耳机',
        left: sample.ears.LEFT,
        right: sample.ears.RIGHT,
      }),
    );
    assert.equal(profile.name, '我的日常耳机');
    assert.equal(profile.left?.ptaDbHl, 53.8);
    assert.equal(profile.right?.ptaDbHl, 60);
  });

  it('支持全量备份 JSON 并自动跳过无测听数据的空档案', () => {
    const sample = JSON.parse(SAMPLE_CONFIG_JSON);
    const imported = parseImportedProfiles(
      JSON.stringify({
        exportedAt: '2026-12-22T09:00:00.000Z',
        profiles: [
          { id: 'empty', name: '空档案', left: null, right: null },
          { id: 'p1', name: '备份档案 A', left: sample.ears.LEFT, right: sample.ears.RIGHT },
        ],
      }),
    );
    assert.equal(imported.length, 1);
    assert.equal(imported[0].name, '备份档案 A');
    assert.equal(imported[0].right?.ptaDbHl, 60);
  });

  it('拒绝空文本与非法 JSON 语法', () => {
    assert.throws(() => parseImportedProfiles('   '), /请粘贴 JSON/);
    assert.throws(() => parseImportedProfiles('{bad json'), /JSON 格式有误/);
  });

  it('拒绝双耳均为空的档案', () => {
    assert.throws(
      () => parseImportedProfiles(JSON.stringify({ version: 1, ears: { LEFT: null, RIGHT: null } })),
      /至少需要包含左耳或右耳/,
    );
  });

  it('拒绝耳别不匹配或频带参数缺失的配置', () => {
    const sample = JSON.parse(SAMPLE_CONFIG_JSON);
    sample.ears.LEFT.ear = 'RIGHT';
    assert.throws(() => parseImportedProfiles(JSON.stringify(sample)), /ear 字段与预期不符/);

    const sample2 = JSON.parse(SAMPLE_CONFIG_JSON);
    delete sample2.ears.RIGHT.compressor;
    assert.throws(() => parseImportedProfiles(JSON.stringify(sample2)), /compressor/);
  });
});

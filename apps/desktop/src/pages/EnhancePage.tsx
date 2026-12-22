import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  List,
  Radio,
  Row,
  Segmented,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
  Upload,
  message,
} from 'antd';
import type { UploadProps } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useNavigate } from 'react-router-dom';
import {
  DEFAULT_GAIN_COMFORT,
  EAR_LABELS,
  GAIN_COMFORT_PRESETS,
  canShiftFullBand,
  withRemap,
  readRemap,
  type RemapSettings,
  effectiveGainDb,
  getGainComfortPreset,
  isGainComfortPreset,
  planFrequencyLowering,
  PROCESSING_SCHEMES,
  type CompensationConfig,
  type Ear,
  type EarCompensation,
  type GainComfortPreset,
  type ProcessingScheme,
} from '@hearlink/domain';
import { ensureAudioReady } from '../audio/audioEngine';
import {
  createSweepBuffer,
  decodeAudioFile,
  playComparison,
  type PlaybackController,
} from '../audio/media';
import { downloadBlob, isAudioFile, processAudioFile, renderEnhancedBuffer } from '../audio/render';
import { RemapPanel } from '../components/RemapPanel';
import { ResponseCurveChart } from '../components/charts';
import {
  describePlan,
  engineErrorMessage,
  isDesktopShell,
  readEngineStatus,
  startEngine,
  stopEngine,
  useEngineStatus,
  writeProfile,
} from '../desktop/systemEngine';
import { localStore } from '../store';
import { configFromProfile } from '../store/profile';

function formatFrequency(frequency: number): string {
  return frequency >= 1000 ? `${frequency / 1000} kHz` : `${frequency} Hz`;
}

const SCHEME_SETTING_KEY = 'processingScheme';
const COMFORT_SETTING_KEY = 'gainComfort';

interface GainRow {
  frequency: number;
  threshold: number | null;
  effective: number;
}

/** 有效增益 = 整条 EQ 链在该频点的实际响应（含相邻频带叠加与前置增益）。 */
function gainRows(ear: EarCompensation): GainRow[] {
  return [...ear.audiogram]
    .sort((a, b) => a.frequency - b.frequency)
    .map((item) => ({
      frequency: item.frequency,
      threshold: item.thresholdDbHl,
      effective: Number(effectiveGainDb(ear, item.frequency).toFixed(1)),
    }));
}

const gainColumns: ColumnsType<GainRow> = [
  { title: '频点', dataIndex: 'frequency', render: (value: number) => formatFrequency(value) },
  {
    title: '听阈',
    dataIndex: 'threshold',
    render: (value: number | null) => (value === null ? '未测出' : `${value} dB`),
  },
  { title: '有效增益', dataIndex: 'effective', render: (value: number) => `${value} dB` },
];

interface FileItem {
  id: string;
  name: string;
  status: 'processing' | 'done' | 'error';
  blob?: Blob;
  outputName?: string;
  error?: string;
  description?: string;
}

export function EnhancePage() {
  const navigate = useNavigate();
  const [config, setConfig] = useState<CompensationConfig | null>(null);
  const [loading, setLoading] = useState(true);

  const [scheme, setScheme] = useState<ProcessingScheme>('gain');
  const [gainComfort, setGainComfort] = useState<GainComfortPreset>(DEFAULT_GAIN_COMFORT);
  const [source, setSource] = useState<'sweep' | 'file'>('sweep');
  const [fileName, setFileName] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [enhanced, setEnhanced] = useState(true);
  const [items, setItems] = useState<FileItem[]>([]);

  const desktopShell = isDesktopShell();
  const { status: engine, setStatus: setEngine } = useEngineStatus();
  const [engineBusy, setEngineBusy] = useState(false);

  const remapKey = useRef('');
  const [remap, setRemap] = useState<RemapSettings | null>(null);
  const [baseline, setBaseline] = useState(false);
  const proposed = useMemo(() => {
    if (!config) return null;
    const ears = [config.ears.LEFT, config.ears.RIGHT].filter(Boolean) as EarCompensation[];
    const reference = ears.sort((a, b) => (b.ptaDbHl ?? 0) - (a.ptaDbHl ?? 0))[0];
    return reference ? planFrequencyLowering(reference.audiogram) : null;
  }, [config]);

  const invalidBand = proposed && !canShiftFullBand(proposed);
  const loweringPlan = useMemo(() => proposed && invalidBand && baseline
    ? { ...proposed, fmin: 4000, reason: '手动选择的实验基线，未按个人听力标定' }
    : proposed, [proposed, invalidBand, baseline]);
  const offlineOnly = scheme === 'frequencyLowering' && remap?.mode === 'compression';
  const blocked = !remap && scheme === 'frequencyLowering' && invalidBand && !baseline;
  // 文件导出始终使用所选增强方案，原音开关只控制播放。
  const baseConfig = useMemo(() => config && ({
    ...config,
    gainComfort,
    frequencyLowering: {
      ...config.frequencyLowering,
      enabled: scheme === 'frequencyLowering',
      fmin: loweringPlan?.fmin ?? 4000,
      fmax: 8000,
      shiftHz: null,
    },
  }), [config, scheme, gainComfort, loweringPlan]);
  const fileConfig = useMemo(() => baseConfig && remap && scheme === 'frequencyLowering'
    ? withRemap(baseConfig, remap) : baseConfig, [remap, baseConfig, scheme]);
  const engineConfig = useMemo(() => fileConfig && ({
    ...fileConfig, bypass: !enhanced, revision: Date.now(),
  }), [fileConfig, enhanced]);

  const fileRef = useRef<File | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [preview, setPreview] = useState('');
  const [syncError, setSyncError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const batch = useRef(new Map<string, AbortController>());
  const batchQueue = useRef(Promise.resolve());
  const playbackRef = useRef<PlaybackController | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [profile, savedScheme, savedComfort] = await Promise.all([
        localStore.getActiveProfile(),
        localStore.getSetting(SCHEME_SETTING_KEY),
        localStore.getSetting(COMFORT_SETTING_KEY),
      ]);
      if (isDesktopShell() && profile) {
        remapKey.current = 'remap.v1.' + profile.id + '.' + profile.updatedAt;
        setRemap(readRemap(await localStore.getSetting(remapKey.current)));
      }
      if (isDesktopShell() && savedScheme === 'frequencyLowering') setScheme(savedScheme);
      if (isGainComfortPreset(savedComfort)) setGainComfort(savedComfort);
      setConfig(configFromProfile(profile));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!desktopShell || !engineConfig) return;
    if (offlineOnly) { setSyncError(''); return; }
    if (blocked && !engineConfig.bypass) {
      setSyncError('当前档案的频段不能完整搬移，未应用此配置。');
      return;
    }
    let active = true;
    setSyncError('');
    void writeProfile(engineConfig).catch((error) => {
      if (active) setSyncError(engineErrorMessage(error));
    });
    return () => { active = false; };
  }, [desktopShell, engineConfig, blocked, offlineOnly]);

  const stop = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setPreparing(false);
    setPreview('');
    playbackRef.current?.stop();
    playbackRef.current = null;
    setPlaying(false);
  }, []);

  const selectScheme = (next: ProcessingScheme) => {
    stop();
    setScheme(next);
    void localStore.setSetting(SCHEME_SETTING_KEY, next);
  };

  const selectComfort = (next: GainComfortPreset) => {
    stop();
    setGainComfort(next);
    void localStore.setSetting(COMFORT_SETTING_KEY, next);
  };

  const comfortOption = getGainComfortPreset(gainComfort);

  useEffect(() => { stop(); }, [engine?.running, stop]);

  const toggleSystemEngine = async (next: boolean) => {
    if (!engineConfig) return;
    stop();
    setEngineBusy(true);
    try {
      const status = next ? await startEngine(engineConfig) : await stopEngine();
      setEngine(status);
      message.success(
        next
          ? '系统引擎已启动，请查看实际生效状态'
          : '系统级增强已关闭，声音恢复原样',
      );
    } catch (error) {
      message.error(engineErrorMessage(error));
      setEngine(await readEngineStatus().catch(() => null));
    } finally {
      setEngineBusy(false);
    }
  };

  useEffect(
    () => () => {
      playbackRef.current?.stop();
      pending.current?.abort();
      batch.current.forEach((job) => job.abort());
    },
    [],
  );

  const play = async () => {
    if (!fileConfig) return;
    stop();
    const job = new AbortController();
    pending.current = job;
    setPreparing(true);
    try {
      const context = await ensureAudioReady();
      if (source === 'file' && !fileRef.current) throw new Error('请先选择一个本地音频文件');
      const buffer = source === 'sweep'
        ? createSweepBuffer(context, { seconds: 10, startHz: 100, endHz: 8000 })
        : await decodeAudioFile(context, fileRef.current!);
      if (buffer.numberOfChannels > 2) throw new Error('暂仅支持单声道和立体声音频');
      job.signal.throwIfAborted();
      const status = desktopShell ? await readEngineStatus() : null;
      const live = status?.running ?? false;
      if (live && offlineOnly) throw new Error('压缩对照仅限离线，请先关闭系统增强');
      if (live && status?.applied?.revision !== engineConfig?.revision) {
        throw new Error('所选配置尚未在系统生效，请等待引擎回执或关闭系统增强后试听');
      }
      const rendered = live ? null : await renderEnhancedBuffer(buffer, fileConfig, scheme, job.signal);
      if (desktopShell && (await readEngineStatus()).pid !== status?.pid) {
        throw new Error('播放设备已切换，请重新播放');
      }
      job.signal.throwIfAborted();
      setPreview(rendered?.description ?? '仅播放原始素材，由系统引擎处理');
      playbackRef.current = playComparison(context, buffer, rendered?.buffer ?? null, {
        enhanced,
        loop: source === 'sweep',
        onEnded: stop,
      });
      setPlaying(true);
    } catch (error) {
      if (!job.signal.aborted) message.error(engineErrorMessage(error));
    } finally {
      if (pending.current === job) {
        pending.current = null;
        setPreparing(false);
      }
    }
  };

  const handlePreviewUpload: UploadProps['beforeUpload'] = (file) => {
    stop();
    fileRef.current = file;
    setFileName(file.name);
    setSource('file');
    return false;
  };

  const handleBatchUpload: UploadProps['beforeUpload'] = (file) => {
    if (!fileConfig) {
      message.warning('请先完成听力自测');
      return Upload.LIST_IGNORE;
    }
    if (!isAudioFile(file)) {
      message.warning(`${file.name}：当前仅支持音频文件`);
      return Upload.LIST_IGNORE;
    }

    const id = crypto.randomUUID();
    setItems((prev) => [...prev, { id, name: file.name, status: 'processing' }]);

    const job = new AbortController();
    batch.current.set(id, job);
    batchQueue.current = batchQueue.current.then(async () => {
      try {
        const result = await processAudioFile(file as File, fileConfig, scheme, job.signal);
        if (job.signal.aborted) return;
        setItems((prev) =>
          prev.map((item) =>
            item.id === id
              ? { ...item, status: 'done', blob: result.blob, outputName: result.name, description: result.description }
              : item,
          ),
        );
      } catch (error) {
        if (job.signal.aborted) return;
        setItems((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: 'error',
                  error: engineErrorMessage(error),
                }
              : item,
          ),
        );
      } finally {
        batch.current.delete(id);
      }
    });

    return false;
  };

  if (!loading && !config) {
    return (
      <Card bordered={false}>
        <Empty description="还没有补偿配置，先完成一次双耳听力自测。">
          <Button type="primary" onClick={() => navigate('/hearing-test')}>
            去测听
          </Button>
        </Empty>
      </Card>
    );
  }

  if (!config) {
    return <Card bordered={false} loading />;
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card bordered={false} loading={loading}>
        <Row gutter={[16, 16]} align="middle">
          <Col flex="auto">
            <Typography.Title level={4} style={{ margin: 0 }}>
              声音增强
            </Typography.Title>
          </Col>

          <Col>
            {desktopShell ? (
              <Space align="center" size={10}>
                <Tag color={engine?.running ? 'green' : 'default'}>
                  {engine?.running ? '系统全局' : '系统级增强未开启'}
                </Tag>
                <Switch
                  checked={Boolean(engine?.running)}
                  disabled={!engine?.running && Boolean(offlineOnly || (blocked && enhanced))}
                  loading={engineBusy}
                  onChange={(checked) => void toggleSystemEngine(checked)}
                  checkedChildren="开"
                  unCheckedChildren="关"
                />
              </Space>
            ) : (
              <Tag>系统级增强需桌面版</Tag>
            )}
          </Col>

          <Col>
            <Segmented
              disabled={preparing || (offlineOnly && Boolean(engine?.running))}
              value={enhanced ? 'enhanced' : 'original'}
              onChange={(value) => {
                const next = value === 'enhanced';
                setEnhanced(next);
                playbackRef.current?.setEnhanced(next);
              }}
              options={[
                { label: '原音', value: 'original' },
                { label: '增强', value: 'enhanced' },
              ]}
            />
          </Col>
        </Row>

        {desktopShell && engine?.running ? (
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 10 }}>
            当前输出：<strong>{engine.applied ? describePlan(engine.applied) : '等待引擎回执'}</strong>
            {offlineOnly ? '（离线压缩不影响系统）' : engine.applied && engine.applied.revision !== engineConfig?.revision ? '（同步中）' : ''}
            {engine.pid ? ` · PID ${engine.pid}` : ''}
          </Typography.Text>
        ) : null}
      </Card>

      {syncError && <Alert type="error" showIcon message="系统配置未更新" description={syncError} />}
      <Card bordered={false} title="增强方案">
        <Radio.Group
          value={scheme}
          onChange={(event) => void selectScheme(event.target.value as ProcessingScheme)}
        >
          <Space direction="vertical" size={12}>
            {PROCESSING_SCHEMES.map((item) => (
              <Radio key={item.key} value={item.key} disabled={!item.available || (!desktopShell && item.key === 'frequencyLowering')}>
                <Space direction="vertical" size={2}>
                  <Space>
                    <Typography.Text strong>{item.label}</Typography.Text>
                    {!desktopShell && item.key === 'frequencyLowering' ? <Tag>仅桌面版</Tag> : null}
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {item.summary}
                  </Typography.Text>
                </Space>
              </Radio>
            ))}
          </Space>
        </Radio.Group>

        {scheme === 'gain' && (
          <div style={{ borderTop: '1px solid #f0f0f0', marginTop: 16, paddingTop: 14 }}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Space wrap align="center" size={12}>
                <Typography.Text strong>听感舒适度</Typography.Text>
                <Segmented
                  value={gainComfort}
                  onChange={(value) => selectComfort(value as GainComfortPreset)}
                  options={GAIN_COMFORT_PRESETS.map((item) => ({
                    label: item.label,
                    value: item.key,
                  }))}
                />
              </Space>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {comfortOption.summary}
              </Typography.Text>
            </Space>
          </div>
        )}

        {!remap && scheme === 'frequencyLowering' && invalidBand && (
          <Alert style={{ marginTop: 16 }} showIcon type="warning"
            message={`档案起点 ${proposed.fmin} Hz 无法按半带宽完整下移`}
            description="可选用 4–8 kHz 下移约 2 kHz 的固定实验参数。选择后也会更新正在运行的系统引擎。"
            action={<Button disabled={baseline} onClick={() => { stop(); setBaseline(true); }}>
              {baseline ? '已选实验基线' : '使用实验基线'}
            </Button>}
          />
        )}
        {scheme === 'frequencyLowering' && desktopShell &&
          <RemapPanel config={config} active={remap} apply={next => {
            stop();
            setRemap(next);
            if (remapKey.current) void localStore.setSetting(remapKey.current, next ? JSON.stringify(next) : null)
              .catch(() => message.warning('实验设置仅在本页有效，未能保存到本机'));
          }} />}
        {scheme === 'frequencyLowering' && !remap && loweringPlan && !blocked ? (
          <Alert
            style={{ marginTop: 14 }}
            type="info"
            showIcon
            message={`${loweringPlan.fmin}–${loweringPlan.fmax} Hz → 下移约 ${(loweringPlan.fmax - loweringPlan.fmin) / 2} Hz`}
          />
        ) : null}
      </Card>

      <Card bordered={false} title="试听">
        <Space wrap>
          <Segmented
            value={source}
            onChange={(value) => {
              setSource(value as 'sweep' | 'file');
              stop();
            }}
            options={[
              { label: '扫频测试音', value: 'sweep' },
              { label: '本地音频', value: 'file' },
            ]}
          />
          <Upload beforeUpload={handlePreviewUpload} showUploadList={false} accept="audio/*">
            <Button>选择文件</Button>
          </Upload>
          {fileName ? <Tag color="blue">{fileName}</Tag> : null}
          <Button type="primary" onClick={play} loading={preparing} disabled={engineBusy || Boolean(blocked || (offlineOnly && engine?.running)) || (desktopShell && !engine)}>
            {playing ? '重新播放' : '播放'}
          </Button>
          <Button danger onClick={stop} disabled={!playing && !preparing}>
            停止
          </Button>
        </Space>
        {preview ? (
          <Typography.Text type="secondary" style={{ display: 'block', marginTop: 10, fontSize: 12 }}>
            {preview}
          </Typography.Text>
        ) : null}
      </Card>

      <Card
        bordered={false}
        title="处理本地文件"
        extra={<Typography.Text type="secondary">导出 16-bit 立体声 WAV</Typography.Text>}
      >
        <Upload multiple disabled={Boolean(blocked)} beforeUpload={handleBatchUpload} showUploadList={false} accept="audio/*">
          <Button type="primary" disabled={Boolean(blocked)}>选择音频文件</Button>
        </Upload>

        {items.length > 0 ? (
          <List
            size="small"
            dataSource={items}
            rowKey="id"
            renderItem={(item) => (
              <List.Item
                actions={[
                  item.status === 'processing' && (
                    <Button key="cancel" size="small" onClick={() => {
                      batch.current.get(item.id)?.abort();
                      setItems((prev) => prev.filter((row) => row.id !== item.id));
                    }}>取消</Button>
                  ),
                  item.status === 'done' && item.blob && item.outputName ? (
                    <Button
                      key="download"
                      size="small"
                      type="primary"
                      onClick={() => downloadBlob(item.blob!, item.outputName!)}
                    >
                      下载
                    </Button>
                  ) : null,
                ].filter(Boolean)}
              >
                <Space>
                  <span>{item.name}</span>
                  {item.description && <Tag>{item.description}</Tag>}
                  {item.status === 'processing' ? <Tag color="processing">处理中</Tag> : null}
                  {item.status === 'done' ? <Tag color="green">完成</Tag> : null}
                  {item.status === 'error' ? <Tag color="red">{item.error}</Tag> : null}
                </Space>
              </List.Item>
            )}
          />
        ) : null}
      </Card>

      {scheme === 'gain' && <Row gutter={[16, 16]}>
        <Col xs={24} lg={14}>
          <Card bordered={false} title="频率响应">
            <ResponseCurveChart config={config} />
          </Card>
        </Col>
        <Col xs={24} lg={10}>
          <Card bordered={false} title="双耳参数">
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {(['LEFT', 'RIGHT'] as Ear[]).map((ear) => {
                const earConfig = config.ears[ear];
                return (
                  <div key={ear}>
                    <Space style={{ marginBottom: 6 }}>
                      <Tag color={ear === 'LEFT' ? 'blue' : 'red'}>{EAR_LABELS[ear]}</Tag>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {earConfig ? `${earConfig.grade.label} · PTA ${earConfig.ptaDbHl ?? '--'} dB` : '未测听（直通）'}
                      </Typography.Text>
                    </Space>
                    <Table
                      size="small"
                      rowKey="frequency"
                      pagination={false}
                      columns={gainColumns}
                      dataSource={earConfig ? gainRows(earConfig) : []}
                      locale={{ emptyText: '该侧未测听，不做补偿' }}
                    />
                  </div>
                );
              })}
            </Space>
          </Card>
        </Col>
      </Row>}
    </Space>
  );
}

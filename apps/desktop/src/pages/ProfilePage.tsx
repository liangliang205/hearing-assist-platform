import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Collapse,
  Descriptions,
  Empty,
  Input,
  List,
  Modal,
  Popconfirm,
  Row,
  Space,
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
  buildEarCompensation,
  EAR_LABELS,
  effectiveGainDb,
  parseImportedProfiles,
  type Ear,
  type EarCompensation,
  type ImportedProfileData,
} from '@hearlink/domain';
import { AudiogramChart, GainCurveChart, ResponseCurveChart } from '../components/charts';
import { HearingInsights } from '../components/HearingInsights';
import { autoSync } from '../api/sync';
import { localStore } from '../store';
import { applyEar, configFromProfile, emptyProfile, profileSummary } from '../store/profile';
import type { ProfileRecord } from '../store/types';

function formatFrequency(frequency: number): string {
  return frequency >= 1000 ? `${frequency / 1000} kHz` : `${frequency} Hz`;
}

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
    render: (value: number | null) => (value === null ? '未测出' : `${value} dB HL`),
  },
  {
    title: '有效增益',
    dataIndex: 'effective',
    render: (value: number) => `${value} dB`,
  },
];

function defaultImportName(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `导入档案 ${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function summarizeImported(item: ImportedProfileData): string {
  const parts: string[] = [];
  if (item.left) parts.push(`左耳 PTA ${item.left.ptaDbHl ?? '--'} dB（${item.left.grade.label}）`);
  if (item.right) parts.push(`右耳 PTA ${item.right.ptaDbHl ?? '--'} dB（${item.right.grade.label}）`);
  return parts.join(' · ');
}

export function ProfilePage() {
  const navigate = useNavigate();
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importName, setImportName] = useState('');
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);

  const importPreview = useMemo<{ items: ImportedProfileData[] | null; error: string | null }>(() => {
    if (!importText.trim()) return { items: null, error: null };
    try {
      return { items: parseImportedProfiles(importText), error: null };
    } catch (error) {
      return {
        items: null,
        error: error instanceof Error ? error.message : '无法解析该 JSON 内容',
      };
    }
  }, [importText]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [list, active] = await Promise.all([
        localStore.listProfiles(),
        localStore.getActiveProfile(),
      ]);
      setProfiles(list);
      setActiveId(active?.id ?? null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const active = profiles.find((item) => item.id === activeId) ?? null;
  const config = configFromProfile(active);

  const activate = async (id: string) => {
    await localStore.setActiveProfile(id);
    await load();
  };

  const createProfile = async () => {
    const profile = emptyProfile(`档案 ${profiles.length + 1}`);
    await localStore.saveProfile(profile);
    await localStore.setActiveProfile(profile.id);
    await load();
    message.success('已新建档案');
  };

  const saveRename = async () => {
    if (!renaming) return;
    const target = profiles.find((item) => item.id === renaming.id);
    if (!target) return;
    const name = renaming.name.trim() || target.name;
    await localStore.saveProfile({ ...target, name, updatedAt: new Date().toISOString() });
    setRenaming(null);
    await load();
  };

  const removeProfile = async (id: string) => {
    await localStore.deleteProfile(id);
    await load();
    message.success('已删除档案');
  };

  /** 用最近一次测听记录重新计算补偿参数（处方规则变更后可用它刷新旧档案）。 */
  const rebuildCompensation = async () => {
    const current = await localStore.getActiveProfile();
    if (!current) return;

    const sessions = await localStore.listSessions();
    let updated = current;
    let rebuilt = 0;

    for (const ear of ['LEFT', 'RIGHT'] as Ear[]) {
      const latest = sessions.find(
        (item) => item.ear === ear && item.finishedAt && item.results.length > 0,
      );
      if (!latest) continue;

      const compensation = buildEarCompensation({
        ear,
        testId: latest.id,
        results: latest.results,
      });
      updated = applyEar(updated, ear, compensation);
      rebuilt += 1;
    }

    if (rebuilt === 0) {
      message.warning('没有找到可用的测听记录，请先完成一次测听');
      return;
    }

    await localStore.saveProfile(updated);
    void autoSync(updated);
    await load();
    message.success(`已按最近测听记录重算 ${rebuilt} 只耳的补偿参数`);
  };

  const copyConfig = async () => {
    if (!config) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      message.success('补偿配置已复制到剪贴板');
    } catch {
      message.error('复制失败，请展开下方 JSON 手动复制');
    }
  };

  const openImportModal = () => {
    setImportName('');
    setImportText('');
    setImportOpen(true);
  };

  const handleImportFile: UploadProps['beforeUpload'] = (file) => {
    void file
      .text()
      .then((content) => {
        setImportText(content);
        if (!importName.trim()) {
          const baseName = file.name.replace(/\.json$/i, '').trim();
          if (baseName) setImportName(baseName);
        }
      })
      .catch(() => {
        message.error('读取文件失败，请重试');
      });
    return false;
  };

  const confirmImport = async () => {
    if (!importPreview.items || importPreview.items.length === 0) {
      message.error(importPreview.error ?? '请先粘贴或选择有效的 JSON 档案');
      return;
    }

    setImporting(true);
    try {
      const now = new Date();
      const timestamp = now.toISOString();
      const customName = importName.trim();
      const fallbackBase = defaultImportName(now);
      let firstCreated: ProfileRecord | null = null;

      for (const [index, item] of importPreview.items.entries()) {
        const resolvedName =
          importPreview.items.length === 1
            ? customName || item.name || fallbackBase
            : item.name || `${customName || fallbackBase} #${index + 1}`;
        const record: ProfileRecord = {
          id: crypto.randomUUID(),
          name: resolvedName,
          left: item.left,
          right: item.right,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        await localStore.saveProfile(record);
        firstCreated ??= record;
      }

      if (firstCreated) {
        await localStore.setActiveProfile(firstCreated.id);
        void autoSync(firstCreated);
      }

      setImportOpen(false);
      setImportName('');
      setImportText('');
      await load();
      message.success(
        importPreview.items.length === 1
          ? `已导入档案「${firstCreated?.name}」并设为当前使用`
          : `已导入 ${importPreview.items.length} 份档案，当前已切换至「${firstCreated?.name}」`,
      );
    } catch (error) {
      message.error(error instanceof Error ? error.message : '导入档案失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        bordered={false}
        title="听力档案"
        extra={
          <Space>
            <Button onClick={openImportModal}>导入档案</Button>
            <Button onClick={createProfile}>新建档案</Button>
            <Button type="primary" onClick={() => navigate('/hearing-test')}>
              去测听
            </Button>
          </Space>
        }
        loading={loading}
      >
        {profiles.length === 0 ? (
          <Empty description="还没有档案。可以直接去测听，或导入已有的配置 JSON。">
            <Space>
              <Button onClick={openImportModal}>导入档案（JSON）</Button>
              <Button type="primary" onClick={() => navigate('/hearing-test')}>
                去测听
              </Button>
            </Space>
          </Empty>
        ) : (
          <List
            dataSource={profiles}
            rowKey="id"
            renderItem={(item) => (
              <List.Item
                actions={[
                  item.id === activeId ? (
                    <Tag color="blue" key="active">
                      当前使用
                    </Tag>
                  ) : (
                    <Button key="use" size="small" onClick={() => void activate(item.id)}>
                      设为当前
                    </Button>
                  ),
                  <Button
                    key="rename"
                    size="small"
                    type="link"
                    onClick={() => setRenaming({ id: item.id, name: item.name })}
                  >
                    重命名
                  </Button>,
                  <Popconfirm
                    key="delete"
                    title="删除这份档案？"
                    onConfirm={() => void removeProfile(item.id)}
                  >
                    <Button size="small" type="link" danger>
                      删除
                    </Button>
                  </Popconfirm>,
                ]}
              >
                <List.Item.Meta
                  title={
                    renaming?.id === item.id ? (
                      <Space>
                        <Input
                          size="small"
                          value={renaming.name}
                          onChange={(event) => setRenaming({ id: item.id, name: event.target.value })}
                          onPressEnter={() => void saveRename()}
                          autoFocus
                        />
                        <Button size="small" type="primary" onClick={() => void saveRename()}>
                          保存
                        </Button>
                      </Space>
                    ) : (
                      item.name
                    )
                  }
                  description={
                    <Space size={12}>
                      <span>{profileSummary(item)}</span>
                      <span>更新于 {new Date(item.updatedAt).toLocaleString()}</span>
                    </Space>
                  }
                />
              </List.Item>
            )}
          />
        )}
      </Card>

      {!config ? (
        <Card bordered={false}>
          <Empty description="当前档案还没有测听数据，完成一次双耳自测即可生成曲线。">
            <Button type="primary" onClick={() => navigate('/hearing-test')}>
              去测听
            </Button>
          </Empty>
        </Card>
      ) : (
        <>
          <Card bordered={false}>
            <Row gutter={[16, 16]} align="middle">
              <Col flex="auto">
                <Typography.Title level={4} style={{ margin: 0 }}>
                  {active?.name}
                </Typography.Title>
                <Typography.Text type="secondary">
                  整体分级：<Tag color="blue">{config.overallGrade.label}</Tag>
                  取较好耳　·　配置版本 v{config.version}
                </Typography.Text>
              </Col>
              <Col>
                <Space>
                  <Button onClick={() => void rebuildCompensation()}>重算补偿参数</Button>
                  <Button onClick={copyConfig}>复制配置 JSON</Button>
                  <Button type="primary" onClick={() => navigate('/enhance')}>
                    声音增强
                  </Button>
                </Space>
              </Col>
            </Row>
            <Descriptions size="small" column={3} style={{ marginTop: 16 }}>
              <Descriptions.Item label="左耳分级">
                {config.ears.LEFT ? config.ears.LEFT.grade.label : '未测听'}
              </Descriptions.Item>
              <Descriptions.Item label="右耳分级">
                {config.ears.RIGHT ? config.ears.RIGHT.grade.label : '未测听'}
              </Descriptions.Item>
              <Descriptions.Item label="来源">
                {(['LEFT', 'RIGHT'] as Ear[])
                  .map((ear) => {
                    const earConfig = config.ears[ear];
                    return earConfig?.sourceTestId
                      ? `${EAR_LABELS[ear]} ${earConfig.sourceTestId.slice(0, 8)}`
                      : '';
                  })
                  .filter(Boolean)
                  .join(' / ') || '本地测听'}
              </Descriptions.Item>
            </Descriptions>
          </Card>

          <Row gutter={[16, 16]}>
            <Col xs={24} lg={12}>
              <Card bordered={false} title="听力曲线">
                <AudiogramChart
                  left={config.ears.LEFT?.audiogram ?? null}
                  right={config.ears.RIGHT?.audiogram ?? null}
                />
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card bordered={false} title="补偿增益">
                <GainCurveChart left={config.ears.LEFT} right={config.ears.RIGHT} />
              </Card>
            </Col>
          </Row>

          <HearingInsights config={config} />

          <Card bordered={false} title="频率响应">
            <ResponseCurveChart config={config} />
          </Card>

          <Row gutter={[16, 16]}>
            <Col xs={24} lg={12}>
              <Card bordered={false} title="左耳参数">
                <Table
                  size="small"
                  rowKey="frequency"
                  pagination={false}
                  columns={gainColumns}
                  dataSource={config.ears.LEFT ? gainRows(config.ears.LEFT) : []}
                />
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card bordered={false} title="右耳参数">
                <Table
                  size="small"
                  rowKey="frequency"
                  pagination={false}
                  columns={gainColumns}
                  dataSource={config.ears.RIGHT ? gainRows(config.ears.RIGHT) : []}
                />
              </Card>
            </Col>
          </Row>

          <Card bordered={false} title="配置 JSON">
            <Collapse
              items={[
                {
                  key: 'json',
                  label: '展开完整 JSON',
                  children: <pre className="config-json">{JSON.stringify(config, null, 2)}</pre>,
                },
              ]}
            />
          </Card>
        </>
      )}

      <Modal
        title="导入听力档案（JSON）"
        open={importOpen}
        width={640}
        onCancel={() => setImportOpen(false)}
        onOk={() => void confirmImport()}
        okText="导入并设为当前"
        cancelText="取消"
        confirmLoading={importing}
        okButtonProps={{ disabled: !importPreview.items }}
        destroyOnClose
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            粘贴配置 JSON，或选择本地 `.json` 文件导入。
          </Typography.Text>

          <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
            <Input
              style={{ width: 320 }}
              value={importName}
              onChange={(event) => setImportName(event.target.value)}
              placeholder="档案名称（可选，留空自动命名）"
              maxLength={60}
            />
            <Upload
              beforeUpload={handleImportFile}
              showUploadList={false}
              accept=".json,application/json"
            >
              <Button>选择本地 JSON 文件</Button>
            </Upload>
          </Space>

          <Input.TextArea
            rows={10}
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
            placeholder='粘贴完整的 JSON 配置，例如 { "version": 1, "ears": { "LEFT": ..., "RIGHT": ... } }'
            style={{ fontFamily: 'Consolas, Menlo, monospace', fontSize: 12 }}
          />

          {importPreview.error ? (
            <Alert type="error" showIcon message="配置校验未通过" description={importPreview.error} />
          ) : null}

          {importPreview.items ? (
            <Alert
              type="success"
              showIcon
              message={
                importPreview.items.length === 1
                  ? '已识别 1 份有效档案'
                  : `已识别 ${importPreview.items.length} 份有效档案`
              }
              description={
                <Space direction="vertical" size={4}>
                  {importPreview.items.map((item, index) => (
                    <span key={index}>
                      {item.name ? `${item.name}：` : ''}
                      {summarizeImported(item)}
                    </span>
                  ))}
                </Space>
              }
            />
          ) : null}
        </Space>
      </Modal>
    </Space>
  );
}

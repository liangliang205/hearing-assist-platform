import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Descriptions, Popconfirm, Space, Tag, Typography, message } from 'antd';
import { localStore } from '../store';
import { downloadBlob } from '../audio/render';
import { useAuth } from '../auth/AuthProvider';
import { isDesktopShell } from '../desktop/systemEngine';
import { usePrivacy } from '../privacy/PrivacyProvider';

export function SettingsPage() {
  const desktopShell = isDesktopShell();
  const [profileCount, setProfileCount] = useState(0);
  const [sessionCount, setSessionCount] = useState(0);
  const [loading, setLoading] = useState(true);

  const { user } = useAuth();
  const { state: consentState, revoke, prompt } = usePrivacy();

  const handleRevoke = async () => {
    const deleted = await revoke();
    if (deleted) {
      message.success('已撤回同意并删除云端档案');
    } else {
      message.warning('已撤回同意；云端删除未完成，可稍后重试');
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [profiles, sessions] = await Promise.all([
        localStore.listProfiles(),
        localStore.listSessions(),
      ]);
      setProfileCount(profiles.length);
      setSessionCount(sessions.length);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const exportAll = async () => {
    const json = await localStore.exportAll();
    downloadBlob(new Blob([json], { type: 'application/json' }), 'hearlink-backup.json');
    message.success('已导出备份文件');
  };

  const clearSessions = async () => {
    await localStore.clearSessions();
    await load();
    message.success('测听记录已清空');
  };

  const clearAll = async () => {
    await localStore.clearAll();
    await load();
    message.success('全部数据已清空');
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card bordered={false} title="数据管理" loading={loading}>
        <Descriptions size="small" column={2} style={{ marginBottom: 16 }}>
          <Descriptions.Item label="听力档案">{profileCount} 份</Descriptions.Item>
          <Descriptions.Item label="测听记录">{sessionCount} 条</Descriptions.Item>
        </Descriptions>
        <Space wrap>
          <Button onClick={() => void exportAll()}>导出全部数据</Button>
          <Popconfirm title="清空所有测听记录？档案会保留。" onConfirm={() => void clearSessions()}>
            <Button>清空测听记录</Button>
          </Popconfirm>
          <Popconfirm
            title="清空全部数据？"
            description="档案与记录都会被删除，且无法恢复。"
            okButtonProps={{ danger: true }}
            onConfirm={() => void clearAll()}
          >
            <Button danger>清空全部数据</Button>
          </Popconfirm>
        </Space>
      </Card>

      <Card bordered={false} title="账号与隐私">
        {user ? (
          <>
            <Descriptions size="small" column={2} style={{ marginBottom: 12 }}>
              <Descriptions.Item label="账号">{user.username}</Descriptions.Item>
              <Descriptions.Item label="同步状态">
                <Tag color={consentState === 'accepted' ? 'green' : 'default'}>
                  {consentState === 'accepted' ? '已同意 · 自动同步' : '未开启同步'}
                </Tag>
              </Descriptions.Item>
            </Descriptions>
            {consentState === 'accepted' ? (
              <Popconfirm
                title="撤回同步同意？"
                description="将立即停止上传，并删除云端已保存的档案。"
                okButtonProps={{ danger: true }}
                onConfirm={() => void handleRevoke()}
              >
                <Button danger>撤回同步同意</Button>
              </Popconfirm>
            ) : (
              <Button type="primary" onClick={prompt}>
                同意并开启同步
              </Button>
            )}
          </>
        ) : (
          <Typography.Text type="secondary">本地模式（未登录，仅存本机）</Typography.Text>
        )}
      </Card>

      <Card bordered={false} title="关于">
        <Descriptions size="small" column={2}>
          <Descriptions.Item label="版本">v0.1.0</Descriptions.Item>
          <Descriptions.Item label="运行形态">
            <Tag color={desktopShell ? 'green' : 'default'}>
              {desktopShell ? '桌面版' : '浏览器预览'}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label="本地存储">
            {desktopShell ? 'SQLite' : 'localStorage'}
          </Descriptions.Item>
          <Descriptions.Item label="音频处理">
            {desktopShell ? 'Rust 引擎' : '浏览器 Web Audio'}
          </Descriptions.Item>
        </Descriptions>
        <Typography.Text type="secondary" style={{ display: 'block', marginTop: 12, fontSize: 12 }}>
          仅作辅助聆听参考，不作为医疗诊断依据。
        </Typography.Text>
      </Card>
    </Space>
  );
}

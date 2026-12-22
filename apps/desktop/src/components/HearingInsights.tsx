import { Alert, Card, Space, Tag, Typography } from 'antd';
import {
  describeHearing,
  EAR_LABELS,
  type CompensationConfig,
  type Ear,
} from '@hearlink/domain';

/** 测听结果通俗解读：展示左右耳各频段听音情况、日常影响与使用建议。 */
export function HearingInsights({ config }: { config: CompensationConfig }) {
  const ears: Ear[] = ['LEFT', 'RIGHT'];
  const tips = Array.from(
    new Set(
      ears.flatMap((ear) => {
        const earConfig = config.ears[ear];
        return earConfig ? describeHearing(earConfig.audiogram).tips : [];
      }),
    ),
  );

  return (
    <Card bordered={false} title="结果解读">
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        {ears.map((ear) => {
          const earConfig = config.ears[ear];
          if (!earConfig) {
            return (
              <Typography.Text key={ear} type="secondary">
                {EAR_LABELS[ear]}：尚未测听
              </Typography.Text>
            );
          }
          const description = describeHearing(earConfig.audiogram);
          return (
            <div key={ear}>
              <Space style={{ marginBottom: 4 }}>
                <Tag color={ear === 'LEFT' ? 'blue' : 'red'}>{EAR_LABELS[ear]}</Tag>
                <Typography.Text strong>{description.headline}</Typography.Text>
              </Space>
              <ul className="plain-list">
                {description.bands.map((band) => (
                  <li key={band.key}>
                    <Typography.Text type={band.severity === 'good' ? 'secondary' : undefined}>
                      {band.text}
                    </Typography.Text>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}

        <Alert
          type="info"
          showIcon
          message="使用建议"
          description={
            <ul className="plain-list">
              {tips.map((tip) => (
                <li key={tip}>{tip}</li>
              ))}
            </ul>
          }
        />
      </Space>
    </Card>
  );
}

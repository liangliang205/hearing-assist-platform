import { useMemo, useState } from 'react';
import { Alert, Button, Segmented, Space, Tag, Typography } from 'antd';
import { candidates, experimental, type CompensationConfig, type CopyLevel, type RemapSettings } from '@hearlink/domain';

/** Frequency ranges only, not a prediction of aided hearing thresholds. */
function BandMap({ settings }: { settings: RemapSettings }) {
  const compressed = settings.mode === 'compression';
  const from = compressed ? [3000, 8000] : [settings.source, settings.source + 1000];
  const to = compressed ? [3000, 5000] : [settings.target, settings.target + 1000];
  const x = (hz: number) => 88 + Math.log2(hz / 1000) * 180;
  const label = (range: number[]) => range.map(v => v / 1000).join('–') + ' kHz';
  return <svg viewBox="0 0 680 132" role="img" aria-label={label(from) + ' 映射至 ' + label(to)}
    style={{ display:'block', width:'100%', maxWidth:820, background:'#f6f9fc', borderRadius:12 }}>
    {[1000,1500,2000,3000,4000,5000,6000,8000].map(hz => <g key={hz}>
      <line x1={x(hz)} y1={12} x2={x(hz)} y2={99} stroke="#dce5ee" />
      <text x={x(hz)} y={119} fill="#53647b" textAnchor="middle" fontSize={12}>{hz / 1000}k</text>
    </g>)}
    <path d={`M ${x(from[0])} 36 H ${x(from[1])} L ${x(to[1])} 73 H ${x(to[0])} Z`}
      fill="#c8daed" opacity={0.78} />
    {[from,to].map((range,i) => <g key={i} transform={`translate(0 ${i*60})`}>
      <text x={17} y={30} fill="#243950" fontSize={14}>{i ? '目标区' : '源频段'}</text>
      <rect x={x(range[0])} y={15} width={x(range[1])-x(range[0])} height={21} rx={4}
        fill={i ? '#0c8275' : '#3667bd'}/>
      <text x={x(range[0])-9} textAnchor="end" y={30} fontSize={13} fill="#23405a">{label(range)}</text>
    </g>)}
  </svg>;
}

export function RemapPanel({ config, active, apply }: {
  config: CompensationConfig;
  active: RemapSettings | null;
  apply: (settings: RemapSettings | null) => void;
}) {
  const windows = useMemo(() => candidates(config), [config]);
  const [draft, setDraft] = useState<RemapSettings>(() => {
    const shared = windows.find((w) => w.ears.length === 2);
    return active ?? { ...experimental, source: shared?.source ?? 4000, target: shared?.target ?? 2000,
      levels: { LEFT: config.ears.LEFT ? -18 : null, RIGHT: config.ears.RIGHT ? -18 : null } };
  });
  const { source, target, levels } = draft;
  const compress = draft.mode === 'compression';
  const names = { narrow: '窄带搬移', gated: '条件门控', compression: '频率压缩' };
  const current = windows.find(w => w.source === source && w.target === target);
  const band = (hz: number) => `${hz / 1000}–${hz / 1000 + 1} kHz`;
  return <section style={{borderTop:'1px solid #e7edf4',marginTop:18,paddingTop:16}}>
    <Space direction="vertical" size={14} style={{width:'100%'}}>
      <Space wrap><Typography.Text strong>双耳重映射实验</Typography.Text>
        <Tag color={active ? 'blue' : 'default'}>{active ? '已选 · ' + names[active.mode] : '当前为旧版宽带'}</Tag>
      </Space>
      <Segmented value={draft.mode} options={Object.entries(names).map(([value,label])=>({value,label}))}
        onChange={mode=>setDraft({...draft,mode:mode as RemapSettings['mode']})} />
      {draft.mode==='gated' && <Typography.Text type="secondary" style={{fontSize:12}}>仅高频占优时加入副本。</Typography.Text>}
      {compress ? <Alert type="warning" showIcon message="仅限本地试听与导出（3–8 kHz → 3–5 kHz），请先关闭系统增强" /> : <>
      <Alert showIcon type={current?.ears.length === 2 ? 'info' : 'warning'}
        message={current ? '档案推荐：' + current.ears.map(e=>e==='LEFT'?'左耳':'右耳').join('、') : '手动实验频段'} />
      {windows.length > 0 && <Space wrap>{windows.map(w =>
        <Button key={w.source+'-'+w.target} onClick={() => setDraft({ ...draft, source:w.source, target:w.target,
          levels:{ LEFT:w.ears.includes('LEFT') ? -18 : null, RIGHT:w.ears.includes('RIGHT') ? -18 : null } })}>
          {w.ears.length===2?'双耳':w.ears[0]==='LEFT'?'左耳':'右耳'} · {band(w.source)} → {band(w.target)}
        </Button>)}</Space>}
      <Space wrap>
        <span>频带</span>
        <Segmented value={source + '-' + target} options={[[4000,2000],[6000,2000],[6000,3000]].map(([s,t])=>({
          label:band(s)+' → '+band(t), value:s+'-'+t,
        }))} onChange={v=>{const [s,t]=String(v).split('-').map(Number);setDraft({...draft,source:s,target:t});}} />
      </Space>
      </>}
      <BandMap settings={draft} />
      {(['LEFT','RIGHT'] as const).map(ear=>
        <Space key={ear} wrap><span>{ear==='LEFT'?'左耳':'右耳'}</span>
          {compress ? <Segmented value={levels[ear] !== null ? '开启' : '关闭'} options={['关闭','开启']}
            disabled={!config.ears[ear]} onChange={value=>setDraft({...draft,levels:{...levels,[ear]:value==='开启'?-18:null}})} />
          : <Segmented value={levels[ear] ?? 0} disabled={!config.ears[ear]} options={[
            {label:'关闭',value:0},{label:'弱 −18 dB',value:-18},{label:'中 −12 dB',value:-12},{label:'强 −6 dB',value:-6}
          ]} onChange={value=>setDraft({...draft,levels:{...levels,[ear]: (value || null) as CopyLevel}})} />}
          {!config.ears[ear] && <Tag>未测</Tag>}
        </Space>)}
      {active && (active.mode !== draft.mode || active.source !== source || active.target !== target ||
        active.levels.LEFT !== levels.LEFT || active.levels.RIGHT !== levels.RIGHT) &&
        <Tag color="orange">图中为待应用参数</Tag>}
      <Space wrap>
        <Button type="primary" disabled={!levels.LEFT && !levels.RIGHT} onClick={()=>apply(draft)}>应用{names[draft.mode]}</Button>
        {active && <Button onClick={()=>apply(null)}>返回宽带基线</Button>}
      </Space>
    </Space>
  </section>;
}

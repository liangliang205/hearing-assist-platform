# 方案一（增益补偿）三频段 WDRC 与听感舒适度档位设计文档

> **编写日期**：2026-12-22  
> **前置研究依据**：[增益补偿失真与爆音_量化研究报告.md](../reports/增益补偿失真与爆音_量化研究报告.md)  
> **适用范围**：`@hearlink/domain`、`rust/hearlink-audio`、`apps/desktop`（浏览器试听/导出 + Tauri 桌面实时引擎）

---

## 1. 改造目标

针对真实听障用户在高频陡降型听力曲线下反馈的「人声发炸」与「声音爆掉」问题，依据前期量化研究结论（M3 / M4 对照数据），将方案一（增益补偿）从「全电平恒定线性放大 + 末端硬削波/宽带压缩」升级为 **LR4 三频段宽动态范围压缩（WDRC）+ 5 ms 真峰值前瞻限幅（MPO）**，并向用户开放两档听感舒适度选择：

| 档位标识 | 界面名称 | 对应研究模型 | 核心特性与适用场景 |
| --- | --- | --- | --- |
| `balanced`（默认） | **均衡清晰（推荐）** | M3 | 轻声高频补偿充分（上限 26 dB），中大声平滑压缩，真实人声 0% 削波、抽吸 < 0.6 dB，兼顾辅音清晰度与耐听度。 |
| `gentle` | **柔和舒适** | M4 | 轻声高频上限收敛至 19 dB、压缩更柔和，齿音温和不刺耳，适合对人声发尖敏感或长时间佩戴/追剧/开会场景。 |

---

## 2. 共享数据契约（`@hearlink/domain`）

### 2.1 类型与预设参数

在 `packages/domain/src/schemes.ts` 中新增唯一真源定义：

```ts
export type GainComfortPreset = 'balanced' | 'gentle';
```

每档对应的三频段 WDRC 参数表（分频点固定为 **600 Hz** 与 **1800 Hz**，4 阶 Linkwitz-Riley）：

| 频段 | 目标轻声增益来源（由档案有效增益推导） | 轻声上限 (`balanced` / `gentle`) | 压缩拐点 `tk` (`balanced` / `gentle`) | 压缩比 `CR` (`balanced` / `gentle`) | 起音 / 释放 |
| --- | --- | ---: | ---: | ---: | ---: |
| 低频（< 600 Hz） | `avg(eff(250), eff(500))` | 12 dB / 12 dB | -35 dBFS / -35 dBFS | 1.35:1 / 1.35:1 | 10 ms / 120 ms |
| 中频（600–1800 Hz） | `eff(1000)` | 16 dB / 16 dB | -38 dBFS / -38 dBFS | 1.75:1 / 1.80:1 | 8 ms / 90 ms |
| 高频（> 1800 Hz） | `avg(eff(2k), eff(4k), eff(8k))` | **26 dB / 19 dB** | **-44 dBFS / -45 dBFS** | **2.80:1 / 3.00:1** | 4 ms / 60 ms |

- 软拐点宽度统一 `6 dB`；动态增益下限夹到 `≥ 0 dB`（不会把信号压到比原音更小）。
- 末端保护：**5 ms 真峰值前瞻软限幅器**，天花板 `-1.0 dBFS`，释放 `80 ms`，极值兜底 `-0.2 dBFS` `tanh` 软饱和，保证 **0.000% 硬削波**。

### 2.2 配置与引擎回执扩展（向后兼容）

- `CompensationConfig`（TS & Rust `profile.rs`）：新增可选字段 `gainComfort?: GainComfortPreset`（缺省解析为 `'balanced'`，旧档案/旧 `profile.json` 零破坏）。
- `AppliedPlan`（Rust `lowering.rs` & TS `systemEngine.ts`）：新增可选字段 `gainComfort?: GainComfortPreset | null`（方案一时返回当前生效档位，原音直通或方案二时为 `null`）。

---

## 3. DSP 处理架构（Rust 与 Web 严格同源）

### 3.1 处理管线

```text
输入样本 x (L/R 独立)
  ├─ bypass == true ──────────────────────────► 原样直通（delay = 0）
  ├─ frequencyLowering.enabled == true ───────► STFT 频率重映射（delay = 1024，互斥）
  └─ 方案一 · 增益补偿（单耳已测听时）:
       LR4 4 阶三频段分频（600 Hz / 1800 Hz，低频做 1800 Hz 全通相位对齐）
         ├── Low  (< 600 Hz)  → RMS 包络 WDRC
         ├── Mid  (600–1800)  → RMS 包络 WDRC
         └── High (> 1800 Hz) → RMS 包络 WDRC
       求和 → 5 ms 真峰值前瞻软限幅器（-1.0 dBFS，delay = round(0.005 * fs)）→ 输出
```

- **实时零分配（Rust `wdrc.rs`）**：分频滤波器采用预分配二阶节数组；5 ms 前瞻限幅器采用固定容量环形延迟缓冲 + O(1) 摊还单调双端队列计算滑动窗口最大峰值，音频回调内零 `malloc`/锁操作。
- **延迟自动对齐**：`Pipeline` 在方案一下向 `AppliedPlan.delay_frames` 报告 `lookahead_frames`（48 kHz 下 240 帧 = 5 ms）；`Renderer` 离线渲染自动裁掉前导延迟并补齐尾部零帧，保证 `playComparison` 原音↔增强切换零时间错位。
- **未测听耳直通**：若某侧耳配置为 `None`，该声道仅做等长延迟对齐（不加增益、不压缩），保持左右耳时间对齐。
- **双端一致（Web 浏览器）**：在 `apps/desktop/src/audio/wdrc.ts` 实现与 Rust `wdrc.rs` 逐公式一致的 TypeScript 处理器，供浏览器试听（`renderEnhancedBuffer`）与批量 WAV 导出直接调用，确保「浏览器试听 = 导出 WAV = 桌面系统级引擎」。

---

## 4. 前端交互设计（`EnhancePage.tsx`）

1. 在「增强方案」卡片中，当选中「方案一 · 增益补偿」时，展示 **「听感舒适度」** 切换区（`Segmented` / 卡片式说明）：
   - **均衡清晰（推荐）**：轻声辅音更清晰，中大声自动平滑压限不爆音。
   - **柔和舒适**：高频更温和不刺耳，适合对齿音敏感或长时间聆听。
2. 持久化与热更新：
   - 存入 `localStore` setting（键名 `gainComfort`），下次打开自动恢复。
   - 切换档位立即停止当前试听（防止听到旧档位缓冲），桌面版立即写回 `profile.json` 触发 Rust 引擎 **1 秒内无锁热更新**。
3. 状态与导出反馈：
   - 桌面引擎状态栏显示 `增益补偿 · 均衡清晰` 或 `增益补偿 · 柔和舒适`。
   - 试听提示与导出文件名标明档位（如 `xxx-增益补偿-柔和舒适.wav`）。

---

## 5. 验证计划

| 维度 | 验收标准 |
| --- | --- |
| `@hearlink/domain` 单测 | 覆盖 `GAIN_COMFORT_PRESETS`、默认回退、参数合法性 |
| `rust/hearlink-audio` 单测与集成测试 | ① LR4 合成幅频误差 < 0.2 dB；② -18/-12 dBFS 高频输入 0% 削波（`max(|y|) < 1.0`）、THD < 1%；③ 4 kHz 突发对 500 Hz 抽吸 < 1.0 dB；④ `gentle` 高频输出显著温和于 `balanced`；⑤ 实时 `Pipeline` 与离线 `Renderer` 逐样本一致 |
| 全仓类型检查与 Sidecar | `pnpm typecheck` 全绿；`pnpm sidecar` 重新构建同步给 Tauri 桌面端 |
| 浏览器实测 | 打开 `http://localhost:5173/enhance`，切换「均衡清晰 ↔ 柔和舒适」，确认状态持久化、无控制台报错、扫频试听可用 |

//! 方案一（增益补偿）动态处理：LR4 三频段 WDRC + 5 ms 真峰值前瞻限幅（MPO）。
//!
//! 依据 `docs/research/增益补偿失真与爆音_量化研究报告.md` 实测结论设计：
//! - 使用 4 阶 Linkwitz-Riley（600 Hz / 1800 Hz）分频（低频带全通相位对齐，合成幅频 0 dB 平坦）；
//! - 低/中/高三段各自独立执行 RMS 检波 + 6 dB 软拐点宽动态压缩（WDRC），
//!   解决高频陡降曲线在常规对话电平下「人声发炸」与宽带压限「15 dB 抽吸」问题；
//! - 末端接 5 ms 真峰值前瞻软限幅器（-1.0 dBFS 天花板 + -0.2 dBFS tanh 安全兜底），
//!   彻底取代硬削波 `clamp(-1.0, 1.0)`，音频回调内零堆分配。

use crate::biquad::ChannelChain;
use crate::profile::{CompensationConfig, GainComfortPreset};
use std::f64::consts::{PI, SQRT_2};

pub const CROSSOVER_LOW_HZ: f64 = 600.0;
pub const CROSSOVER_HIGH_HZ: f64 = 1800.0;
pub const LOOKAHEAD_MS: f64 = 5.0;
pub const LIMITER_CEILING_DB: f64 = -1.0;
pub const LIMITER_RELEASE_MS: f64 = 80.0;
const SOFT_KNEE_DB: f64 = 6.0;

/// 5 ms 前瞻限幅引入的固定延迟帧数（48 kHz 下 240 帧）。
pub fn lookahead_frames(sample_rate: f32) -> usize {
    ((sample_rate as f64) * LOOKAHEAD_MS / 1000.0).round().max(1.0) as usize
}

/// 内部双精度二阶节（Direct Form II Transposed），避免低频极点舍入漂移。
#[derive(Clone, Debug)]
struct Biquad64 {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad64 {
    fn butterworth_lowpass(sample_rate: f64, cutoff_hz: f64) -> Self {
        let w0 = 2.0 * PI * (cutoff_hz / sample_rate).clamp(1e-5, 0.45);
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / SQRT_2; // Q = 1 / sqrt(2)
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w0) * 0.5) / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: ((1.0 - cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn butterworth_highpass(sample_rate: f64, cutoff_hz: f64) -> Self {
        let w0 = 2.0 * PI * (cutoff_hz / sample_rate).clamp(1e-5, 0.45);
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / SQRT_2;
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w0) * 0.5) / a0,
            b1: -(1.0 + cos_w0) / a0,
            b2: ((1.0 + cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// 4 阶 Linkwitz-Riley（两个 2 阶 Butterworth 串联）。
#[derive(Clone, Debug)]
struct Lr4Filter {
    s1: Biquad64,
    s2: Biquad64,
}

impl Lr4Filter {
    fn lowpass(sample_rate: f64, cutoff_hz: f64) -> Self {
        let s = Biquad64::butterworth_lowpass(sample_rate, cutoff_hz);
        Self { s1: s.clone(), s2: s }
    }

    fn highpass(sample_rate: f64, cutoff_hz: f64) -> Self {
        let s = Biquad64::butterworth_highpass(sample_rate, cutoff_hz);
        Self { s1: s.clone(), s2: s }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        self.s2.process(self.s1.process(x))
    }
}

/// 三频段 LR4 分频器（低频经 f2 全通相位对齐，三段相加幅频 0 dB 平坦）。
struct Lr4ThreeBand {
    lp1: Lr4Filter,
    hp1: Lr4Filter,
    low_align_lp2: Lr4Filter,
    low_align_hp2: Lr4Filter,
    mid_lp2: Lr4Filter,
    high_hp2: Lr4Filter,
}

impl Lr4ThreeBand {
    fn new(sample_rate: f64) -> Self {
        Self {
            lp1: Lr4Filter::lowpass(sample_rate, CROSSOVER_LOW_HZ),
            hp1: Lr4Filter::highpass(sample_rate, CROSSOVER_LOW_HZ),
            low_align_lp2: Lr4Filter::lowpass(sample_rate, CROSSOVER_HIGH_HZ),
            low_align_hp2: Lr4Filter::highpass(sample_rate, CROSSOVER_HIGH_HZ),
            mid_lp2: Lr4Filter::lowpass(sample_rate, CROSSOVER_HIGH_HZ),
            high_hp2: Lr4Filter::highpass(sample_rate, CROSSOVER_HIGH_HZ),
        }
    }

    #[inline]
    fn split(&mut self, x: f64) -> (f64, f64, f64) {
        let low = self.lp1.process(x);
        let mid_high = self.hp1.process(x);
        let low_aligned = self.low_align_lp2.process(low) + self.low_align_hp2.process(low);
        let mid = self.mid_lp2.process(mid_high);
        let high = self.high_hp2.process(mid_high);
        (low_aligned, mid, high)
    }
}

/// 单频段宽动态范围压缩（WDRC）：RMS 检波 + 6 dB 软拐点。
struct WdrcBand {
    soft_gain_db: f64,
    threshold_db: f64,
    slope: f64, // 1 - 1/CR
    att: f64,
    rel: f64,
    env_sq: f64,
}

impl WdrcBand {
    fn new(
        sample_rate: f64,
        soft_gain_db: f64,
        threshold_db: f64,
        ratio: f64,
        attack_ms: f64,
        release_ms: f64,
    ) -> Self {
        let att = (-1.0 / (sample_rate * attack_ms / 1000.0).max(1.0)).exp();
        let rel = (-1.0 / (sample_rate * release_ms / 1000.0).max(1.0)).exp();
        Self {
            soft_gain_db: soft_gain_db.max(0.0),
            threshold_db,
            slope: if ratio > 1.0 { 1.0 - 1.0 / ratio } else { 0.0 },
            att,
            rel,
            env_sq: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let v = x * x;
        if v > self.env_sq {
            self.env_sq = self.att * self.env_sq + (1.0 - self.att) * v;
        } else {
            self.env_sq = self.rel * self.env_sq + (1.0 - self.rel) * v;
        }
        let rms = self.env_sq.max(1e-24).sqrt();
        let in_db = 20.0 * rms.log10();

        let half = SOFT_KNEE_DB * 0.5;
        let diff = in_db - self.threshold_db;
        let reduction = if diff <= -half {
            0.0
        } else if diff >= half {
            self.slope * diff
        } else {
            let t = diff + half;
            self.slope * (t * t) / (2.0 * SOFT_KNEE_DB)
        };

        let dyn_gain_db = (self.soft_gain_db - reduction).max(0.0);
        let gain = 10.0_f64.powf(dyn_gain_db / 20.0);
        x * gain
    }
}

/// 固定容量单调双端队列，O(1) 摊还维护滑动窗口最大值，音频回调零分配。
struct MonotonicMaxQueue {
    buf: Vec<(u64, f64)>,
    head: usize,
    len: usize,
    cap: usize,
}

impl MonotonicMaxQueue {
    fn new(window: usize) -> Self {
        let cap = window + 1;
        Self { buf: vec![(0, 0.0); cap], head: 0, len: 0, cap }
    }

    #[inline]
    fn push(&mut self, index: u64, value: f64, window: u64) -> f64 {
        // 弹出窗口外过期元素
        while self.len > 0 {
            let (oldest_idx, _) = self.buf[self.head];
            if index.saturating_sub(oldest_idx) >= window {
                self.head = (self.head + 1) % self.cap;
                self.len -= 1;
            } else {
                break;
            }
        }
        // 保持队列从队头到队尾单调递减
        while self.len > 0 {
            let tail = (self.head + self.len - 1) % self.cap;
            if self.buf[tail].1 <= value {
                self.len -= 1;
            } else {
                break;
            }
        }
        let insert_at = (self.head + self.len) % self.cap;
        self.buf[insert_at] = (index, value);
        self.len += 1;
        self.buf[self.head].1
    }
}

/// 5 ms 真峰值前瞻软限幅器（MPO 保护，0% 硬削波）。
pub struct LookaheadLimiter {
    delay: Vec<f64>,
    pos: usize,
    la: usize,
    max_q: MonotonicMaxQueue,
    sample_index: u64,
    ceiling: f64,
    soft_limit: f64,
    att_c: f64,
    rel_c: f64,
    gain: f64,
}

impl LookaheadLimiter {
    pub fn new(sample_rate: f32) -> Self {
        let la = lookahead_frames(sample_rate);
        let ceiling = 10.0_f64.powf(LIMITER_CEILING_DB / 20.0);
        let soft_limit = 10.0_f64.powf(-0.2 / 20.0);
        let att_c = (-4.0 / (la as f64).max(1.0)).exp();
        let rel_c = (-1.0 / ((sample_rate as f64) * LIMITER_RELEASE_MS / 1000.0).max(1.0)).exp();
        Self {
            delay: vec![0.0; la],
            pos: 0,
            la,
            max_q: MonotonicMaxQueue::new(la + 1),
            sample_index: 0,
            ceiling,
            soft_limit,
            att_c,
            rel_c,
            gain: 1.0,
        }
    }

    #[inline]
    pub fn process(&mut self, x: f64) -> f32 {
        let delayed = self.delay[self.pos];
        self.delay[self.pos] = x;
        self.pos += 1;
        if self.pos == self.la {
            self.pos = 0;
        }

        let win_peak = self.max_q.push(self.sample_index, x.abs(), (self.la + 1) as u64);
        self.sample_index += 1;

        let needed = (self.ceiling / win_peak.max(1e-12)).min(1.0);
        if needed < self.gain {
            // 提前 la 帧开始平滑压低，同时确保绝不慢于瞬间上限
            self.gain = self.att_c * self.gain + (1.0 - self.att_c) * needed;
        } else {
            self.gain = self.rel_c * self.gain + (1.0 - self.rel_c) * needed;
        }

        let mut y = delayed * self.gain;
        let abs_y = y.abs();
        if abs_y > self.soft_limit {
            let span = 1.0 - self.soft_limit;
            let excess = (abs_y - self.soft_limit) / span;
            y = y.signum() * (self.soft_limit + span * excess.tanh());
        }
        y as f32
    }
}

/// 固定长度纯延迟线（用于单耳未测听时的声道时间对齐）。
struct DelayLine {
    buf: Vec<f32>,
    pos: usize,
}

impl DelayLine {
    fn new(frames: usize) -> Self {
        Self { buf: vec![0.0; frames.max(1)], pos: 0 }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let out = self.buf[self.pos];
        self.buf[self.pos] = x;
        self.pos += 1;
        if self.pos == self.buf.len() {
            self.pos = 0;
        }
        out
    }
}

enum EarWdrcChannel {
    Active {
        crossover: Lr4ThreeBand,
        low: WdrcBand,
        mid: WdrcBand,
        high: WdrcBand,
        limiter: LookaheadLimiter,
    },
    Passthrough {
        delay: DelayLine,
    },
}

impl EarWdrcChannel {
    fn from_chain(
        chain: Option<&ChannelChain>,
        sample_rate: f32,
        preset: GainComfortPreset,
    ) -> Self {
        let Some(chain) = chain else {
            return Self::Passthrough { delay: DelayLine::new(lookahead_frames(sample_rate)) };
        };

        // 用与领域层/Python 实验完全一致的频点有效增益推导三频段目标
        let g250 = chain.magnitude_db(sample_rate, 250.0) as f64;
        let g500 = chain.magnitude_db(sample_rate, 500.0) as f64;
        let g1k = chain.magnitude_db(sample_rate, 1000.0) as f64;
        let g2k = chain.magnitude_db(sample_rate, 2000.0) as f64;
        let g4k = chain.magnitude_db(sample_rate, 4000.0) as f64;
        let g8k = chain.magnitude_db(sample_rate, 8000.0) as f64;

        let g_low_raw = 0.5 * (g250 + g500);
        let g_mid_raw = g1k;
        let g_high_raw = (g2k + g4k + g8k) / 3.0;

        let (cap_high, cr_mid, cr_high, tk_high) = match preset {
            GainComfortPreset::Balanced => (26.0, 1.75, 2.8, -44.0),
            GainComfortPreset::Gentle => (19.0, 1.80, 3.0, -45.0),
        };

        let fs = sample_rate as f64;
        Self::Active {
            crossover: Lr4ThreeBand::new(fs),
            low: WdrcBand::new(fs, g_low_raw.clamp(0.0, 12.0), -35.0, 1.35, 10.0, 120.0),
            mid: WdrcBand::new(fs, g_mid_raw.clamp(0.0, 16.0), -38.0, cr_mid, 8.0, 90.0),
            high: WdrcBand::new(fs, g_high_raw.clamp(0.0, cap_high), tk_high, cr_high, 4.0, 60.0),
            limiter: LookaheadLimiter::new(sample_rate),
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        match self {
            Self::Active { crossover, low, mid, high, limiter } => {
                let (l, m, h) = crossover.split(x as f64);
                let sum = low.process(l) + mid.process(m) + high.process(h);
                limiter.process(sum)
            }
            Self::Passthrough { delay } => delay.process(x),
        }
    }
}

/// 双耳三频段 WDRC + 5 ms 前瞻限幅处理器。
pub struct StereoWdrc {
    left: EarWdrcChannel,
    right: EarWdrcChannel,
    preset: GainComfortPreset,
    delay_frames: usize,
}

impl StereoWdrc {
    pub fn from_config(config: &CompensationConfig, sample_rate: f32) -> Option<Self> {
        if !config.has_ear(true) && !config.has_ear(false) {
            return None;
        }
        let left_chain = config.has_ear(true).then(|| {
            ChannelChain::new(&config.bands_for(true), config.pre_gain_for(true), sample_rate)
        });
        let right_chain = config.has_ear(false).then(|| {
            ChannelChain::new(&config.bands_for(false), config.pre_gain_for(false), sample_rate)
        });
        let preset = config.gain_comfort;
        Some(Self {
            left: EarWdrcChannel::from_chain(left_chain.as_ref(), sample_rate, preset),
            right: EarWdrcChannel::from_chain(right_chain.as_ref(), sample_rate, preset),
            preset,
            delay_frames: lookahead_frames(sample_rate),
        })
    }

    pub fn preset(&self) -> GainComfortPreset {
        self.preset
    }

    pub fn delay_frames(&self) -> usize {
        self.delay_frames
    }

    #[inline]
    pub fn process_frame(&mut self, left: f32, right: f32) -> (f32, f32) {
        (self.left.process(left), self.right.process(right))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::{EarSettings, Ears, EqBand};

    fn steep_high_loss_config(preset: GainComfortPreset) -> CompensationConfig {
        // 与研究报告中的真实陡降型高频损失档案同量级（右耳 4k/8k ~ +29 dB）
        CompensationConfig {
            version: 1,
            revision: 1,
            gain_comfort: preset,
            ears: Ears {
                left: Some(EarSettings {
                    eq_bands: vec![
                        EqBand { frequency: 250.0, gain_db: 12.0, q: 1.4 },
                        EqBand { frequency: 500.0, gain_db: 3.0, q: 1.4 },
                        EqBand { frequency: 1000.0, gain_db: 5.0, q: 1.4 },
                        EqBand { frequency: 2000.0, gain_db: 21.5, q: 1.4 },
                        EqBand { frequency: 4000.0, gain_db: 17.0, q: 1.4 },
                        EqBand { frequency: 8000.0, gain_db: 31.0, q: 1.4 },
                    ],
                    pre_gain_db: -6.0,
                }),
                right: Some(EarSettings {
                    eq_bands: vec![
                        EqBand { frequency: 250.0, gain_db: 11.0, q: 1.4 },
                        EqBand { frequency: 500.0, gain_db: 7.5, q: 1.4 },
                        EqBand { frequency: 1000.0, gain_db: 10.0, q: 1.4 },
                        EqBand { frequency: 2000.0, gain_db: 17.0, q: 1.4 },
                        EqBand { frequency: 4000.0, gain_db: 23.0, q: 1.4 },
                        EqBand { frequency: 8000.0, gain_db: 28.5, q: 1.4 },
                    ],
                    pre_gain_db: -6.0,
                }),
            },
            frequency_lowering: None,
            bypass: false,
        }
    }

    fn rms(xs: &[f32]) -> f32 {
        (xs.iter().map(|s| (*s as f64) * (*s as f64)).sum::<f64>() / xs.len().max(1) as f64).sqrt()
            as f32
    }

    fn db(v: f32) -> f32 {
        20.0 * v.max(1e-9).log10()
    }

    #[test]
    fn lr4_three_band_sum_is_flat_across_spectrum() {
        let fs = 48_000.0_f64;
        for freq in [125.0, 250.0, 500.0, 600.0, 1000.0, 1800.0, 2000.0, 4000.0, 8000.0] {
            let mut xover = Lr4ThreeBand::new(fs);
            let total = 24_000usize;
            let skip = total / 2;
            let mut in_sq = 0.0;
            let mut out_sq = 0.0;
            for i in 0..total {
                let x = 0.2 * (2.0 * PI * freq * (i as f64) / fs).sin();
                let (l, m, h) = xover.split(x);
                let y = l + m + h;
                if i >= skip {
                    in_sq += x * x;
                    out_sq += y * y;
                }
            }
            let diff_db = 10.0 * (out_sq / in_sq).log10();
            assert!(
                diff_db.abs() < 0.15,
                "{freq} Hz 分频合成幅频偏差 {diff_db:+.3} dB 超过 0.15 dB"
            );
        }
    }

    #[test]
    fn high_level_signal_never_hard_clips_and_preserves_wdrc_compression() {
        let fs = 48_000.0_f32;
        for preset in [GainComfortPreset::Balanced, GainComfortPreset::Gentle] {
            let cfg = steep_high_loss_config(preset);
            // 对比 -36 dBFS（轻声）、-24 dBFS（轻中声）、-18 dBFS（正常对话）、-12 dBFS（大声）在 4 kHz 的实际增益
            let mut gains = Vec::new();
            for lvl_db in [-36.0_f32, -24.0, -18.0, -12.0] {
                let mut wdrc = StereoWdrc::from_config(&cfg, fs).unwrap();
                let amp = 10.0_f32.powf(lvl_db / 20.0) * 2.0_f32.sqrt();
                let total = 24_000usize;
                let mut out_r = Vec::with_capacity(total);
                let mut max_abs = 0.0_f32;
                for i in 0..total {
                    let t = i as f32 / fs;
                    let x = amp * (2.0 * std::f32::consts::PI * 4000.0 * t).sin();
                    let (_l, r) = wdrc.process_frame(x, x);
                    max_abs = max_abs.max(r.abs());
                    out_r.push(r);
                }
                assert!(
                    max_abs < 0.9999,
                    "{preset:?} @ {lvl_db} dBFS 出现硬削波：max_abs={max_abs}"
                );
                let out_rms = db(rms(&out_r[total / 2..]));
                gains.push(out_rms - lvl_db);
            }
            // WDRC 核心性质：轻声(-36) > 轻中声(-24) > 对话(-18) >= 大声(-12)
            assert!(
                gains[0] > gains[1] + 4.0 && gains[1] > gains[2] + 1.5 && gains[2] >= gains[3] - 0.1,
                "{preset:?} 未呈现期望 WDRC 压缩趋势：{gains:?}"
            );
        }
    }

    #[test]
    fn gentle_preset_is_softer_than_balanced_in_high_band() {
        let fs = 48_000.0_f32;
        let run_4k = |preset: GainComfortPreset, lvl_db: f32| -> f32 {
            let cfg = steep_high_loss_config(preset);
            let mut wdrc = StereoWdrc::from_config(&cfg, fs).unwrap();
            let amp = 10.0_f32.powf(lvl_db / 20.0) * 2.0_f32.sqrt();
            let total = 24_000usize;
            let mut out_r = Vec::with_capacity(total);
            for i in 0..total {
                let t = i as f32 / fs;
                let x = amp * (2.0 * std::f32::consts::PI * 4000.0 * t).sin();
                let (_l, r) = wdrc.process_frame(x, x);
                out_r.push(r);
            }
            db(rms(&out_r[total / 2..])) - lvl_db
        };

        let soft_bal = run_4k(GainComfortPreset::Balanced, -36.0);
        let soft_gen = run_4k(GainComfortPreset::Gentle, -36.0);
        let mid_bal = run_4k(GainComfortPreset::Balanced, -18.0);
        let mid_gen = run_4k(GainComfortPreset::Gentle, -18.0);

        assert!(
            soft_bal - soft_gen > 5.0,
            "轻声高频柔和档应明显更温和：balanced={soft_bal:.1}dB, gentle={soft_gen:.1}dB"
        );
        assert!(
            mid_bal - mid_gen > 4.0,
            "对话电平高频柔和档应明显更温和：balanced={mid_bal:.1}dB, gentle={mid_gen:.1}dB"
        );
    }

    #[test]
    fn high_frequency_burst_does_not_pump_500hz_band() {
        // 复现研究报告 S4 Pumping 实验：持续 500 Hz (-24 dBFS)，1.0-1.5s 叠加 4 kHz (-16 dBFS)
        let fs = 48_000.0_f32;
        let cfg = steep_high_loss_config(GainComfortPreset::Balanced);
        let mut wdrc = StereoWdrc::from_config(&cfg, fs).unwrap();
        let total = 96_000usize;
        let a500 = 10.0_f32.powf(-24.0 / 20.0) * 2.0_f32.sqrt();
        let a4k = 10.0_f32.powf(-16.0 / 20.0) * 2.0_f32.sqrt();

        let mut out_r = Vec::with_capacity(total);
        for i in 0..total {
            let t = i as f32 / fs;
            let mut x = a500 * (2.0 * std::f32::consts::PI * 500.0 * t).sin();
            if (1.0..=1.5).contains(&t) {
                x += a4k * (2.0 * std::f32::consts::PI * 4000.0 * t).sin();
            }
            let (_l, r) = wdrc.process_frame(x, x);
            out_r.push(r);
        }

        // 用 DFT 投影分别测量 0.5-0.9s 与 1.15-1.45s 两段的 500 Hz 幅度
        let mag500 = |slice: &[f32]| -> f32 {
            let (mut re, mut im) = (0.0_f64, 0.0_f64);
            for (k, &s) in slice.iter().enumerate() {
                let p = 2.0 * PI * 500.0 * (k as f64) / (fs as f64);
                re += (s as f64) * p.cos();
                im -= (s as f64) * p.sin();
            }
            (2.0 * re.hypot(im) / slice.len() as f64) as f32
        };

        let before = db(mag500(&out_r[24_000..43_200]));
        let during = db(mag500(&out_r[55_200..69_600]));
        let dip_db = before - during;
        assert!(
            dip_db.abs() < 1.0,
            "4 kHz 突发时 500 Hz 抽吸衰减应 < 1.0 dB，实测 {dip_db:+.2} dB"
        );
    }
}

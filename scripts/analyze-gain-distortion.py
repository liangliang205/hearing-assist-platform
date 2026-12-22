#!/usr/bin/env python3
"""
HearLink 增益补偿「人声发炸 / 声音爆掉」量化研究测试脚本。

用法：
  D:\\conda\\python.exe scripts\\analyze-gain-distortion.py \
      --profile "%APPDATA%\\HearLink\\profile.json" \
      --speech "<path-to-48k-wav>" \
      --out-dir "<dir-for-wav-and-json>"
"""

from __future__ import annotations

import argparse
import json
import math
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy import signal
from scipy.io import wavfile

FS = 48_000.0
TEST_FREQS = [250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0]


# ---------------------------------------------------------------------------
# 1. 与 Rust biquad.rs 完全同源的 RBJ Peaking EQ
# ---------------------------------------------------------------------------

def rbj_peaking_coeffs(fs: float, frequency: float, gain_db: float, q: float) -> Tuple[np.ndarray, np.ndarray]:
    """与 rust/hearlink-audio/src/biquad.rs::Biquad::peaking 完全一致的系数。"""
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * min(max(frequency / fs, 1e-6), 0.49)
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * max(q, 1e-3))

    a0 = 1.0 + alpha / a
    b = np.array(
        [
            (1.0 + alpha * a) / a0,
            (-2.0 * cos_w0) / a0,
            (1.0 - alpha * a) / a0,
        ],
        dtype=np.float64,
    )
    a_coef = np.array(
        [
            1.0,
            (-2.0 * cos_w0) / a0,
            (1.0 - alpha / a) / a0,
        ],
        dtype=np.float64,
    )
    return b, a_coef


def build_eq_sos(bands: List[dict], fs: float = FS) -> np.ndarray:
    rows = []
    for band in bands:
        b, a = rbj_peaking_coeffs(fs, float(band["frequency"]), float(band["gainDb"]), float(band["q"]))
        rows.append([b[0], b[1], b[2], a[0], a[1], a[2]])
    if not rows:
        return np.array([[1.0, 0.0, 0.0, 1.0, 0.0, 0.0]], dtype=np.float64)
    return np.asarray(rows, dtype=np.float64)


def apply_linear_eq(x: np.ndarray, ear: dict, fs: float = FS) -> np.ndarray:
    """严格等价于 Rust ChannelChain::process（preGain + 串联 Peaking EQ，无削波）。"""
    pre = 10.0 ** (float(ear["preGainDb"]) / 20.0)
    sos = build_eq_sos(ear["eqBands"], fs)
    return signal.sosfilt(sos, x.astype(np.float64) * pre)


def db20(val: float) -> float:
    return 20.0 * math.log10(max(abs(val), 1e-12))


def rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(x), dtype=np.float64)))


def rms_db(x: np.ndarray) -> float:
    return db20(rms(x))


def peak_db(x: np.ndarray) -> float:
    return db20(float(np.max(np.abs(x)))) if x.size else -240.0


# ---------------------------------------------------------------------------
# 2. 动态处理器构建块（用于 M1 / M2 / M3 / M4 对照）
# ---------------------------------------------------------------------------

def envelope_follower(x: np.ndarray, fs: float, attack_ms: float, release_ms: float, mode: str = "peak") -> np.ndarray:
    """一阶平滑包络检波器（dB 域外推用）。"""
    att = math.exp(-1.0 / max(1.0, fs * attack_ms / 1000.0))
    rel = math.exp(-1.0 / max(1.0, fs * release_ms / 1000.0))
    abs_x = np.abs(x)
    if mode == "rms":
        abs_x = abs_x * abs_x
    env = np.empty_like(abs_x, dtype=np.float64)
    state = 0.0
    for i in range(len(abs_x)):
        v = float(abs_x[i])
        if v > state:
            state = att * state + (1.0 - att) * v
        else:
            state = rel * state + (1.0 - rel) * v
        env[i] = state
    if mode == "rms":
        env = np.sqrt(np.maximum(env, 1e-24))
    return np.maximum(env, 1e-12)


def soft_knee_gain_db(level_db: np.ndarray, threshold_db: float, ratio: float, knee_db: float) -> np.ndarray:
    """标准软拐点压缩增益衰减（返回 <= 0 dB 的增益变化量）。"""
    if ratio <= 1.0:
        return np.zeros_like(level_db)
    slope = 1.0 - 1.0 / ratio
    if knee_db <= 1e-6:
        over = np.maximum(0.0, level_db - threshold_db)
        return -over * slope

    half = knee_db / 2.0
    diff = level_db - threshold_db
    gr = np.zeros_like(level_db)
    in_knee = (diff > -half) & (diff < half)
    above = diff >= half
    gr[in_knee] = -slope * ((diff[in_knee] + half) ** 2) / (2.0 * knee_db)
    gr[above] = -slope * diff[above]
    return gr


def apply_compressor(
    x: np.ndarray,
    fs: float,
    threshold_db: float,
    ratio: float,
    knee_db: float,
    attack_ms: float,
    release_ms: float,
    mode: str = "peak",
) -> Tuple[np.ndarray, np.ndarray]:
    env = envelope_follower(x, fs, attack_ms, release_ms, mode=mode)
    lvl_db = 20.0 * np.log10(env)
    gr_db = soft_knee_gain_db(lvl_db, threshold_db, ratio, knee_db)
    gain = 10.0 ** (gr_db / 20.0)
    return x * gain, gr_db


def apply_lookahead_limiter(
    x: np.ndarray,
    fs: float,
    ceiling_db: float = -1.0,
    lookahead_ms: float = 5.0,
    release_ms: float = 80.0,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    真实 5 ms 前瞻峰值限幅器（MPO 保护）：
    1. 用滑动窗口最大值检测未来 lookahead_ms 内的峰值；
    2. 对增益曲线按 lookahead 时长平滑上升，保证峰值到达时增益已完全就位；
    3. 末端配 -0.3 dBFS 软饱和保护（仅防极端样本间过冲），实现 0% 硬削波。
    """
    from scipy.ndimage import maximum_filter1d

    la_samples = max(1, int(round(fs * lookahead_ms / 1000.0)))
    ceiling = 10.0 ** (ceiling_db / 20.0)

    # 延迟音频信号 la_samples，使检波器提前看到峰值
    delayed = np.concatenate([np.zeros(la_samples, dtype=np.float64), x[:-la_samples]]) if la_samples < len(x) else np.zeros_like(x)

    # 滑动窗口最大绝对值（前瞻窗）
    abs_x = np.abs(x)
    win_peak = maximum_filter1d(abs_x, size=la_samples, origin=-(la_samples // 2))
    needed_gain = np.minimum(1.0, ceiling / np.maximum(win_peak, 1e-12))

    # 增益平滑：下降（压限）用快速追踪，恢复用 release_ms
    att_c = math.exp(-3.0 / max(1.0, la_samples))
    rel_c = math.exp(-1.0 / max(1.0, fs * release_ms / 1000.0))
    smooth_g = np.empty_like(needed_gain)
    g = 1.0
    for i in range(len(needed_gain)):
        target = float(needed_gain[i])
        if target < g:
            g = min(target, att_c * g + (1.0 - att_c) * target)
        else:
            g = rel_c * g + (1.0 - rel_c) * target
        smooth_g[i] = g

    y = delayed * smooth_g
    # 极端安全软饱和（阈值 ceiling，仅微调极端残余）
    limit = 10.0 ** (-0.2 / 20.0)
    y = np.where(np.abs(y) > limit, np.sign(y) * (limit + (1.0 - limit) * np.tanh((np.abs(y) - limit) / (1.0 - limit))), y)
    gr_db = 20.0 * np.log10(np.maximum(smooth_g, 1e-12))
    return y, gr_db


def lr4_split_3band(x: np.ndarray, fs: float, f1: float = 600.0, f2: float = 1800.0) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    4 阶 Linkwitz-Riley 三频段分频（两个 2 阶 Butterworth 串联）。
    注意：LR4 在分频点相位同相，低+中+高幅频合成平坦（0 dB 波动）。
    """
    sos_lp1 = signal.butter(2, f1, btype="lowpass", fs=fs, output="sos")
    sos_hp1 = signal.butter(2, f1, btype="highpass", fs=fs, output="sos")
    sos_lp2 = signal.butter(2, f2, btype="lowpass", fs=fs, output="sos")
    sos_hp2 = signal.butter(2, f2, btype="highpass", fs=fs, output="sos")

    # 低频：< f1（LR4 = 两次 2 阶）
    low = signal.sosfilt(sos_lp1, signal.sosfilt(sos_lp1, x))
    # 中+高：> f1
    mid_high = signal.sosfilt(sos_hp1, signal.sosfilt(sos_hp1, x))

    # 对低频做全通相位对齐（简化用 f2 全通等价：LP2 + HP2 的 LR4 相位）
    low_aligned = signal.sosfilt(sos_lp2, signal.sosfilt(sos_lp2, low)) + signal.sosfilt(sos_hp2, signal.sosfilt(sos_hp2, low))
    mid = signal.sosfilt(sos_lp2, signal.sosfilt(sos_lp2, mid_high))
    high = signal.sosfilt(sos_hp2, signal.sosfilt(sos_hp2, mid_high))
    return low_aligned, mid, high


def ear_effective_gains_at_freqs(ear: dict, fs: float = FS) -> Dict[float, float]:
    sos = build_eq_sos(ear["eqBands"], fs)
    pre_db = float(ear["preGainDb"])
    out = {}
    for f in TEST_FREQS:
        _, h = signal.sosfreqz(sos, worN=[f], fs=fs)
        out[f] = db20(abs(h[0])) + pre_db
    return out


# ---------------------------------------------------------------------------
# 3. 五组对照模型（M0 - M4）
# ---------------------------------------------------------------------------

@dataclass
class ProcessResult:
    output: np.ndarray
    pre_clip_peak_db: float
    clipped_samples: int
    clip_ratio_pct: float
    clip_events: int
    extra: Dict[str, float]


def count_clip_stats(y_pre: np.ndarray, y_out: np.ndarray, thresh: float = 0.999) -> Tuple[int, float, int]:
    clipped = np.abs(y_pre) >= 1.0
    n_clip = int(np.sum(clipped))
    ratio = 100.0 * n_clip / max(1, len(y_pre))
    # 统计连续 >= 3 样本削波的团簇（人耳对连续削波最敏感，表现为爆破/劈裂声）
    events = 0
    run = 0
    for c in clipped:
        if c:
            run += 1
        else:
            if run >= 3:
                events += 1
            run = 0
    if run >= 3:
        events += 1
    return n_clip, ratio, events


def run_model(model_name: str, x: np.ndarray, ear: dict, fs: float = FS) -> ProcessResult:
    if model_name == "M0_Rust_Current":
        y_pre = apply_linear_eq(x, ear, fs)
        y = np.clip(y_pre, -1.0, 1.0)
        n_clip, ratio, events = count_clip_stats(y_pre, y)
        return ProcessResult(y, peak_db(y_pre), n_clip, ratio, events, {})

    if model_name == "M1_Web_Current":
        y_eq = apply_linear_eq(x, ear, fs)
        comp = ear["compressor"]
        lim = ear["limiter"]
        y_c, gr_c = apply_compressor(
            y_eq, fs,
            threshold_db=float(comp["thresholdDb"]),
            ratio=float(comp["ratio"]),
            knee_db=float(comp["kneeDb"]),
            attack_ms=float(comp["attackMs"]),
            release_ms=float(comp["releaseMs"]),
            mode="rms",
        )
        y_l, gr_l = apply_compressor(
            y_c, fs,
            threshold_db=float(lim["thresholdDb"]),
            ratio=float(lim["ratio"]),
            knee_db=0.0,
            attack_ms=float(lim["attackMs"]),
            release_ms=float(lim["releaseMs"]),
            mode="peak",
        )
        y = np.clip(y_l, -1.0, 1.0)
        n_clip, ratio, events = count_clip_stats(y_l, y)
        return ProcessResult(
            y, peak_db(y_l), n_clip, ratio, events,
            {"comp_max_gr_db": float(np.min(gr_c)), "lim_max_gr_db": float(np.min(gr_l))},
        )

    if model_name == "M2_Linear_Lookahead":
        y_eq = apply_linear_eq(x, ear, fs)
        y, gr_l = apply_lookahead_limiter(y_eq, fs, ceiling_db=-1.0, lookahead_ms=5.0, release_ms=80.0)
        # 检查是否超过 1.0（理论应为 0）
        n_clip, ratio, events = count_clip_stats(y, y)
        return ProcessResult(
            y, peak_db(y_eq), n_clip, ratio, events,
            {"lim_max_gr_db": float(np.min(gr_l)), "lim_mean_gr_db": float(np.mean(gr_l))},
        )

    if model_name in ("M3_WDRC_3Band", "M4_WDRC_Smooth"):
        gains = ear_effective_gains_at_freqs(ear, fs)
        g_low = 0.5 * (gains[250.0] + gains[500.0])
        g_mid = gains[1000.0]
        g_high_raw = (gains[2000.0] + gains[4000.0] + gains[8000.0]) / 3.0

        if model_name == "M3_WDRC_3Band":
            # 轻声按处方全额，中大声按听力学 WDRC 平滑压缩
            cap_high = 26.0
            cr_low, cr_mid, cr_high = 1.35, 1.75, 2.8
            tk_low, tk_mid, tk_high = -35.0, -38.0, -44.0
        else:
            # M4：限制极高频无残余区盲目堆增益，进一步控制中高频前倾度
            cap_high = 19.0
            cr_low, cr_mid, cr_high = 1.35, 1.8, 3.0
            tk_low, tk_mid, tk_high = -35.0, -38.0, -45.0

        g_low_soft = min(g_low, 12.0)
        g_mid_soft = min(g_mid, 16.0)
        g_high_soft = min(g_high_raw, cap_high)

        low, mid, high = lr4_split_3band(x, fs, f1=600.0, f2=1800.0)

        def wdrc_band(sig: np.ndarray, soft_gain_db: float, tk_db: float, cr: float, att: float, rel: float) -> Tuple[np.ndarray, np.ndarray]:
            env = envelope_follower(sig, fs, att, rel, mode="rms")
            in_db = 20.0 * np.log10(env)
            # 轻声（<= tk_db）给足 soft_gain_db；高于 tk_db 按 1/cr 斜率压缩，避免大声过冲
            # 压缩使输入高于 tk_db 的增量按 (1 - 1/cr) 衰减，且总增益不低于 0 dB（保留原音下限）
            over = np.maximum(0.0, in_db - tk_db)
            dyn_gain_db = np.maximum(0.0, soft_gain_db - over * (1.0 - 1.0 / cr))
            # 软拐点平滑（6 dB knee）
            knee = 6.0
            in_k = (in_db > tk_db - knee / 2.0) & (in_db < tk_db + knee / 2.0)
            if np.any(in_k):
                d = in_db[in_k] - tk_db
                red = (1.0 - 1.0 / cr) * ((d + knee / 2.0) ** 2) / (2.0 * knee)
                dyn_gain_db[in_k] = np.maximum(0.0, soft_gain_db - red)
            return sig * (10.0 ** (dyn_gain_db / 20.0)), dyn_gain_db

        y_low, gl = wdrc_band(low, g_low_soft, tk_low, cr_low, att=10.0, rel=120.0)
        y_mid, gm = wdrc_band(mid, g_mid_soft, tk_mid, cr_mid, att=8.0, rel=90.0)
        y_high, gh = wdrc_band(high, g_high_soft, tk_high, cr_high, att=4.0, rel=60.0)

        y_sum = y_low + y_mid + y_high
        y_out, gr_lim = apply_lookahead_limiter(y_sum, fs, ceiling_db=-1.0, lookahead_ms=5.0, release_ms=80.0)
        n_clip, ratio, events = count_clip_stats(y_out, y_out)
        return ProcessResult(
            y_out,
            peak_db(y_sum),
            n_clip,
            ratio,
            events,
            {
                "mean_gain_low_db": float(np.mean(gl)),
                "mean_gain_mid_db": float(np.mean(gm)),
                "mean_gain_high_db": float(np.mean(gh)),
                "lim_max_gr_db": float(np.min(gr_lim)),
            },
        )

    raise ValueError(f"Unknown model: {model_name}")


# ---------------------------------------------------------------------------
# 4. 测试信号与声学指标计算
# ---------------------------------------------------------------------------

def measure_thd_n_pct(y: np.ndarray, f0: float, fs: float = FS) -> float:
    """稳态段 Hann 窗 FFT 测 THD+N（%）。"""
    steady = y[int(0.4 * len(y)):]
    n = len(steady)
    win = np.hanning(n)
    spec = np.fft.rfft(steady * win)
    mag2 = np.abs(spec) ** 2
    freqs = np.fft.rfftfreq(n, 1.0 / fs)
    bin_f0 = int(round(f0 * n / fs))
    # 剔除基频主瓣（±5 bin）与直流（< 20 Hz）
    mask_fund = (np.arange(len(mag2)) >= max(1, bin_f0 - 5)) & (np.arange(len(mag2)) <= min(len(mag2) - 1, bin_f0 + 5))
    mask_valid = freqs >= 20.0
    fund_power = float(np.sum(mag2[mask_fund]))
    other_power = float(np.sum(mag2[mask_valid & (~mask_fund)]))
    if fund_power <= 1e-24:
        return 0.0
    return 100.0 * math.sqrt(other_power / fund_power)


def measure_imd_pct(y: np.ndarray, f1: float, f2: float, fs: float = FS) -> float:
    """双音测试测非线性互调 + 谐波总失真占比（%）。"""
    steady = y[int(0.4 * len(y)):]
    n = len(steady)
    win = np.hanning(n)
    spec = np.fft.rfft(steady * win)
    mag2 = np.abs(spec) ** 2
    freqs = np.fft.rfftfreq(n, 1.0 / fs)
    b1 = int(round(f1 * n / fs))
    b2 = int(round(f2 * n / fs))
    idx = np.arange(len(mag2))
    mask_f1 = (idx >= max(1, b1 - 5)) & (idx <= min(len(mag2) - 1, b1 + 5))
    mask_f2 = (idx >= max(1, b2 - 5)) & (idx <= min(len(mag2) - 1, b2 + 5))
    mask_fund = mask_f1 | mask_f2
    mask_valid = freqs >= 20.0
    fund_power = float(np.sum(mag2[mask_fund]))
    dist_power = float(np.sum(mag2[mask_valid & (~mask_fund)]))
    if fund_power <= 1e-24:
        return 0.0
    return 100.0 * math.sqrt(dist_power / fund_power)


def band_rms_db(x: np.ndarray, fs: float, lo: float, hi: float) -> float:
    sos = signal.butter(4, [lo, hi], btype="bandpass", fs=fs, output="sos")
    return rms_db(signal.sosfilt(sos, x))


def make_ltass_speech_signal(seconds: float = 8.0, fs: float = FS, target_rms_db: float = -18.0, seed: int = 42) -> np.ndarray:
    """
    合成国际长时平均语音频谱（LTASS, Byrne et al. 1994）+ 4 Hz 音节起伏 + 周期性 3-7 kHz 齿音爆发。
    """
    rng = np.random.default_rng(seed)
    n = int(round(seconds * fs))
    white = rng.standard_normal(n)

    # 频域按 LTASS 目标谱整形（相对 500 Hz 峰值的典型语音谱斜率）
    freqs = np.fft.rfftfreq(n, 1.0 / fs)
    ltass_f = np.array([60, 125, 250, 500, 1000, 2000, 4000, 6300, 8000, 12000, 24000], dtype=np.float64)
    ltass_db = np.array([-22, -6, -2, 0, -4, -9, -15, -19, -22, -32, -55], dtype=np.float64)
    shape_db = np.interp(np.maximum(freqs, 1.0), ltass_f, ltass_db)
    spec = np.fft.rfft(white) * (10.0 ** (shape_db / 20.0))
    speech_noise = np.fft.irfft(spec, n=n)

    # 4 Hz 音节包络（模拟自然说话强弱停顿）
    t = np.arange(n) / fs
    syllable = 0.55 + 0.45 * np.sin(2.0 * math.pi * 3.8 * t) * np.sin(2.0 * math.pi * 0.65 * t + 0.4)
    # 局部重音强调（每 2 秒一次 +4 dB 重读）
    emphasis = 1.0 + 0.6 * np.exp(-0.5 * (((t % 2.0) - 0.8) / 0.08) ** 2)
    y = speech_noise * np.maximum(syllable, 0.08) * emphasis

    # 叠加周期性高频齿音/爆破音爆发（3.5-7 kHz，每 1.0 秒一次，持续 80 ms）
    sos_sib = signal.butter(4, [3500.0, 7000.0], btype="bandpass", fs=fs, output="sos")
    sib_raw = signal.sosfilt(sos_sib, rng.standard_normal(n))
    sib_raw /= max(rms(sib_raw), 1e-12)
    sib_env = np.zeros(n, dtype=np.float64)
    for k in range(int(seconds)):
        start = int((k + 0.45) * fs)
        dur = int(0.08 * fs)
        if start + dur < n:
            sib_env[start:start + dur] = np.hanning(dur)
    # 齿音 RMS 比总语音低 10 dB（真实语音典型 s/sh 强度）
    y_rms = rms(y)
    y = y + sib_raw * sib_env * (y_rms * (10.0 ** (-8.0 / 20.0)))

    # 归一化到目标 RMS dBFS
    cur = rms(y)
    target_lin = 10.0 ** (target_rms_db / 20.0)
    y = y * (target_lin / max(cur, 1e-12))
    return y


def measure_pumping_db(model_name: str, ear: dict, fs: float = FS) -> float:
    """
    宽带抽吸（Pumping）量化实验：
    持续输入 500 Hz 低中频纯音（-24 dBFS），在 1.0s~1.5s 突发叠加 4000 Hz 齿音（-16 dBFS）。
    测量 500 Hz 稳态段（0.5-0.9s）与齿音爆发段（1.1-1.45s）中 500 Hz 分量的幅度衰减（dB）。
    衰减越大，说明高频爆发时把低中频连带压塌越严重（抽吸感）。
    """
    n = int(2.0 * fs)
    t = np.arange(n) / fs
    a500 = 10.0 ** (-24.0 / 20.0) * math.sqrt(2.0)
    a4000 = 10.0 ** (-16.0 / 20.0) * math.sqrt(2.0)
    x = a500 * np.sin(2.0 * math.pi * 500.0 * t)
    burst_mask = (t >= 1.0) & (t <= 1.5)
    x[burst_mask] += a4000 * np.sin(2.0 * math.pi * 4000.0 * t[burst_mask])

    res = run_model(model_name, x, ear, fs)
    sos_500 = signal.butter(4, [400.0, 600.0], btype="bandpass", fs=fs, output="sos")
    y500 = signal.sosfilt(sos_500, res.output)
    before = rms_db(y500[int(0.5 * fs):int(0.9 * fs)])
    during = rms_db(y500[int(1.15 * fs):int(1.45 * fs)])
    return before - during  # 正值 = 低频被拉低多少 dB


# ---------------------------------------------------------------------------
# 5. 主实验流程
# ---------------------------------------------------------------------------

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", required=True, help="profile.json 路径")
    parser.add_argument("--speech", default="", help="48 kHz 中文语音 WAV 路径（可选）")
    parser.add_argument("--out-dir", default="", help="输出对比 WAV 与 JSON 结果目录")
    args = parser.parse_args()

    profile = json.loads(Path(args.profile).read_text(encoding="utf-8"))
    ears = {"LEFT": profile["ears"]["LEFT"], "RIGHT": profile["ears"]["RIGHT"]}
    models = ["M0_Rust_Current", "M1_Web_Current", "M2_Linear_Lookahead", "M3_WDRC_3Band", "M4_WDRC_Smooth"]

    report: dict = {"ears": {}, "S1_single_tone": {}, "S2_imd": {}, "S3_impulse": {}, "S4_ltass": {}, "S4_pumping": {}, "S5_speech": {}}

    # ---- S3: 冲激响应、连续频响、群延迟 ----
    print("=== S3: Impulse, Continuous Frequency Response & Group Delay ===")
    w_freqs = np.geomspace(20.0, 20_000.0, 2000)
    for ear_key, ear in ears.items():
        sos = build_eq_sos(ear["eqBands"], FS)
        pre_db = float(ear["preGainDb"])
        _, h = signal.sosfreqz(sos, worN=w_freqs, fs=FS)
        mag_db = 20.0 * np.log10(np.maximum(np.abs(h), 1e-12)) + pre_db
        max_idx = int(np.argmax(mag_db))
        min_idx = int(np.argmin(mag_db))

        # 群延迟（逐节叠加）
        gd_total = np.zeros_like(w_freqs)
        for row in sos:
            _, gd = signal.group_delay((row[:3], row[3:]), w=w_freqs, fs=FS)
            gd_total += gd
        gd_ms = gd_total * 1000.0 / FS
        max_gd_idx = int(np.argmax(np.abs(gd_ms)))

        # 单位冲激响应
        imp = np.zeros(int(0.2 * FS), dtype=np.float64)
        imp[0] = 1.0
        ir = apply_linear_eq(imp, ear, FS)
        ir_peak = float(np.max(np.abs(ir)))
        # -60 dB 衰减时间
        thresh60 = ir_peak * 1e-3
        above60 = np.where(np.abs(ir) >= thresh60)[0]
        decay60_ms = float(above60[-1]) * 1000.0 / FS if len(above60) else 0.0

        eff_at_test = ear_effective_gains_at_freqs(ear, FS)
        headroom_limit_db = {str(int(f)): round(-g, 2) for f, g in eff_at_test.items()}

        report["S3_impulse"][ear_key] = {
            "effective_gain_db": {str(int(f)): round(g, 2) for f, g in eff_at_test.items()},
            "clip_onset_input_dbfs": headroom_limit_db,
            "continuous_peak_db": round(float(mag_db[max_idx]), 2),
            "continuous_peak_hz": round(float(w_freqs[max_idx]), 1),
            "continuous_min_db": round(float(mag_db[min_idx]), 2),
            "continuous_min_hz": round(float(w_freqs[min_idx]), 1),
            "max_group_delay_ms": round(float(gd_ms[max_gd_idx]), 3),
            "max_group_delay_hz": round(float(w_freqs[max_gd_idx]), 1),
            "impulse_peak_linear": round(ir_peak, 2),
            "impulse_peak_db": round(db20(ir_peak), 2),
            "ringing_decay_60db_ms": round(decay60_ms, 2),
        }
        print(f"  [{ear_key}] peak={mag_db[max_idx]:+.2f}dB @ {w_freqs[max_idx]:.0f}Hz | "
              f"maxGD={gd_ms[max_gd_idx]:.3f}ms @ {w_freqs[max_gd_idx]:.0f}Hz | "
              f"IR_peak={ir_peak:.2f}x ({db20(ir_peak):+.1f}dB) | RT60_ring={decay60_ms:.2f}ms")

    # ---- S1: 单频扫电平（以最苛刻的右耳 4kHz + 左耳 2kHz/8kHz 为重点，测全 6 频点）----
    print("\n=== S1: Single-Tone Swept-Level (M0 vs M1 vs M3) ===")
    levels = [-36.0, -24.0, -18.0, -12.0, -6.0]
    dur_s = 0.6
    n_s1 = int(dur_s * FS)
    t_s1 = np.arange(n_s1) / FS

    for ear_key in ("LEFT", "RIGHT"):
        ear = ears[ear_key]
        report["S1_single_tone"][ear_key] = {}
        for m in ("M0_Rust_Current", "M1_Web_Current", "M2_Linear_Lookahead", "M3_WDRC_3Band", "M4_WDRC_Smooth"):
            report["S1_single_tone"][ear_key][m] = {}
            for f in (500.0, 2000.0, 4000.0, 8000.0):
                report["S1_single_tone"][ear_key][m][str(int(f))] = {}
                for lvl in levels:
                    amp = 10.0 ** (lvl / 20.0) * math.sqrt(2.0)  # RMS = lvl dBFS
                    x = amp * np.sin(2.0 * math.pi * f * t_s1)
                    res = run_model(m, x, ear, FS)
                    steady = res.output[int(0.4 * len(res.output)):]
                    out_rms = rms_db(steady)
                    thd = measure_thd_n_pct(res.output, f, FS)
                    report["S1_single_tone"][ear_key][m][str(int(f))][str(int(lvl))] = {
                        "out_rms_db": round(out_rms, 2),
                        "actual_gain_db": round(out_rms - lvl, 2),
                        "pre_clip_peak_db": round(res.pre_clip_peak_db, 2),
                        "clip_pct": round(res.clip_ratio_pct, 2),
                        "thd_n_pct": round(thd, 2),
                    }
        # 打印代表性点（4 kHz 右耳 / 2 kHz 左耳）
        f_show = "2000" if ear_key == "LEFT" else "4000"
        print(f"  [{ear_key} @ {f_show}Hz] -18 dBFS -> "
              + " | ".join(
                  f"{m.split('_')[0]}: gain={report['S1_single_tone'][ear_key][m][f_show]['-18']['actual_gain_db']:+.1f}dB, "
                  f"clip={report['S1_single_tone'][ear_key][m][f_show]['-18']['clip_pct']:.1f}%, "
                  f"THD={report['S1_single_tone'][ear_key][m][f_show]['-18']['thd_n_pct']:.2f}%"
                  for m in models
              ))

    # ---- S2: 双音互调失真 (IMD) ----
    print("\n=== S2: Two-Tone IMD (1k+2k Hz & 2k+4k Hz) ===")
    pairs = [(1000.0, 2000.0), (2000.0, 4000.0)]
    for ear_key in ("LEFT", "RIGHT"):
        ear = ears[ear_key]
        report["S2_imd"][ear_key] = {}
        for f1, f2 in pairs:
            pkey = f"{int(f1)}+{int(f2)}"
            report["S2_imd"][ear_key][pkey] = {}
            for lvl in (-18.0, -12.0):
                # 合成总 RMS = lvl dBFS（两音各占一半能量 = lvl - 3 dB）
                amp = 10.0 ** ((lvl - 3.0103) / 20.0) * math.sqrt(2.0)
                x = amp * (np.sin(2.0 * math.pi * f1 * t_s1) + np.sin(2.0 * math.pi * f2 * t_s1))
                report["S2_imd"][ear_key][pkey][str(int(lvl))] = {}
                for m in models:
                    res = run_model(m, x, ear, FS)
                    imd = measure_imd_pct(res.output, f1, f2, FS)
                    report["S2_imd"][ear_key][pkey][str(int(lvl))][m] = {
                        "imd_pct": round(imd, 2),
                        "clip_pct": round(res.clip_ratio_pct, 2),
                        "pre_clip_peak_db": round(res.pre_clip_peak_db, 2),
                    }
        print(f"  [{ear_key} 2000+4000Hz @ -18 dBFS] "
              + " | ".join(
                  f"{m.split('_')[0]}: IMD={report['S2_imd'][ear_key]['2000+4000']['-18'][m]['imd_pct']:.2f}%, clip={report['S2_imd'][ear_key]['2000+4000']['-18'][m]['clip_pct']:.1f}%"
                  for m in models
              ))

    # ---- S4: LTASS 模拟人声动态 + Pumping ----
    print("\n=== S4: LTASS Speech-Like Signal & Pumping ===")
    for ear_key in ("LEFT", "RIGHT"):
        ear = ears[ear_key]
        report["S4_ltass"][ear_key] = {}
        report["S4_pumping"][ear_key] = {}
        for m in models:
            report["S4_pumping"][ear_key][m] = round(measure_pumping_db(m, ear, FS), 2)

        for lvl in (-30.0, -18.0, -12.0, -6.0):
            x = make_ltass_speech_signal(seconds=6.0, fs=FS, target_rms_db=lvl, seed=42)
            orig_low = band_rms_db(x, FS, 250.0, 1000.0)
            orig_high = band_rms_db(x, FS, 2000.0, 6000.0)
            orig_tilt = orig_high - orig_low
            orig_crest = peak_db(x) - rms_db(x)

            report["S4_ltass"][ear_key][str(int(lvl))] = {
                "original": {
                    "rms_db": round(rms_db(x), 2),
                    "peak_db": round(peak_db(x), 2),
                    "crest_db": round(orig_crest, 2),
                    "tilt_2k6k_vs_250_1k_db": round(orig_tilt, 2),
                },
                "models": {},
            }
            for m in models:
                res = run_model(m, x, ear, FS)
                y = res.output
                y_low = band_rms_db(y, FS, 250.0, 1000.0)
                y_high = band_rms_db(y, FS, 2000.0, 6000.0)
                y_tilt = y_high - y_low
                report["S4_ltass"][ear_key][str(int(lvl))]["models"][m] = {
                    "out_rms_db": round(rms_db(y), 2),
                    "out_peak_db": round(peak_db(y), 2),
                    "pre_clip_peak_db": round(res.pre_clip_peak_db, 2),
                    "crest_db": round(peak_db(y) - rms_db(y), 2),
                    "clip_pct": round(res.clip_ratio_pct, 3),
                    "clip_events": res.clip_events,
                    "delta_tilt_db": round(y_tilt - orig_tilt, 2),
                    "gain_low_250_1k_db": round(y_low - orig_low, 2),
                    "gain_high_2k_6k_db": round(y_high - orig_high, 2),
                }
        print(f"  [{ear_key} Pumping (500Hz dip under 4kHz burst)] "
              + " | ".join(f"{m.split('_')[0]}={report['S4_pumping'][ear_key][m]:+.2f}dB" for m in models))
        print(f"  [{ear_key} LTASS @ -18 dBFS] "
              + " | ".join(
                  f"{m.split('_')[0]}: prePk={report['S4_ltass'][ear_key]['-18']['models'][m]['pre_clip_peak_db']:+.1f}dB, "
                  f"clip={report['S4_ltass'][ear_key]['-18']['models'][m]['clip_pct']:.2f}% ({report['S4_ltass'][ear_key]['-18']['models'][m]['clip_events']}ev), "
                  f"dTilt={report['S4_ltass'][ear_key]['-18']['models'][m]['delta_tilt_db']:+.1f}dB"
                  for m in models
              ))

    # ---- S5: 真实中文语音 WAV 测试 ----
    if args.speech and Path(args.speech).exists():
        print("\n=== S5: Real Mandarin Chinese Speech WAV ===")
        sr, data = wavfile.read(args.speech)
        if data.ndim > 1:
            data = data[:, 0]
        if data.dtype != np.float32 and data.dtype != np.float64:
            data = data.astype(np.float64) / np.iinfo(data.dtype).max
        else:
            data = data.astype(np.float64)
        assert sr == int(FS), f"Expected {FS} Hz WAV, got {sr}"

        # 去掉首尾长静音（> -50 dBFS 有效段用于统计真实语音 RMS）
        active = np.abs(data) > 10.0 ** (-45.0 / 20.0)
        speech_rms_raw = rms(data[active]) if np.any(active) else rms(data)

        out_dir = Path(args.out_dir) if args.out_dir else None
        if out_dir:
            out_dir.mkdir(parents=True, exist_ok=True)

        for lvl in (-18.0, -12.0):
            target_lin = 10.0 ** (lvl / 20.0)
            x = data * (target_lin / max(speech_rms_raw, 1e-12))
            # 防止归一化输入本身越界
            if np.max(np.abs(x)) > 0.98:
                x = x * (0.98 / np.max(np.abs(x)))

            orig_low = band_rms_db(x[active], FS, 250.0, 1000.0)
            orig_high = band_rms_db(x[active], FS, 2000.0, 6000.0)
            orig_tilt = orig_high - orig_low

            report["S5_speech"][str(int(lvl))] = {
                "original": {
                    "active_rms_db": round(rms_db(x[active]), 2),
                    "peak_db": round(peak_db(x), 2),
                    "crest_db": round(peak_db(x) - rms_db(x[active]), 2),
                    "tilt_2k6k_vs_250_1k_db": round(orig_tilt, 2),
                },
                "LEFT": {},
                "RIGHT": {},
            }

            if out_dir and lvl == -18.0:
                wavfile.write(out_dir / "speech_orig_-18dB.wav", int(FS), np.column_stack([x, x]).astype(np.float32))

            for m in models:
                res_l = run_model(m, x, ears["LEFT"], FS)
                res_r = run_model(m, x, ears["RIGHT"], FS)
                for ear_key, res in (("LEFT", res_l), ("RIGHT", res_r)):
                    y = res.output
                    y_low = band_rms_db(y[active], FS, 250.0, 1000.0)
                    y_high = band_rms_db(y[active], FS, 2000.0, 6000.0)
                    report["S5_speech"][str(int(lvl))][ear_key][m] = {
                        "active_rms_db": round(rms_db(y[active]), 2),
                        "out_peak_db": round(peak_db(y), 2),
                        "pre_clip_peak_db": round(res.pre_clip_peak_db, 2),
                        "crest_db": round(peak_db(y) - rms_db(y[active]), 2),
                        "clip_pct": round(res.clip_ratio_pct, 3),
                        "clip_events": res.clip_events,
                        "delta_tilt_db": round((y_high - y_low) - orig_tilt, 2),
                        "gain_low_db": round(y_low - orig_low, 2),
                        "gain_high_db": round(y_high - orig_high, 2),
                    }

                if out_dir and lvl == -18.0:
                    stereo = np.column_stack([res_l.output, res_r.output]).astype(np.float32)
                    wavfile.write(out_dir / f"speech_{m}_-18dB.wav", int(FS), stereo)

            print(f"  [Speech @ {int(lvl)} dBFS, RIGHT ear] "
                  + " | ".join(
                      f"{m.split('_')[0]}: prePk={report['S5_speech'][str(int(lvl))]['RIGHT'][m]['pre_clip_peak_db']:+.1f}dB, "
                      f"clip={report['S5_speech'][str(int(lvl))]['RIGHT'][m]['clip_pct']:.2f}% ({report['S5_speech'][str(int(lvl))]['RIGHT'][m]['clip_events']}ev), "
                      f"dTilt={report['S5_speech'][str(int(lvl))]['RIGHT'][m]['delta_tilt_db']:+.1f}dB"
                      for m in models
                  ))

    if args.out_dir:
        out_json = Path(args.out_dir) / "metrics.json"
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\nSaved full quantitative metrics to: {out_json}")


if __name__ == "__main__":
    main()

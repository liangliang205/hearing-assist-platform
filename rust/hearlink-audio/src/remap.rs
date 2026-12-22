//! Shared stereo clock for the experimental frequency-lowering modes.
use crate::lowering::{sqrt_hann, AppliedPlan, LoweringSettings, FFT_SIZE as N};
use crate::profile::{Advanced, CompensationConfig, Mode};
use rustfft::{num_complex::Complex32 as C, Fft, FftPlanner};
use std::{collections::VecDeque, sync::Arc};
const H: usize = N / 2;
const CEILING: f32 = 0.8912509; // -1 dBFS, sample peak

// Stereo-linked lookahead. The monotone queue never holds more than delay+1 peaks.
struct Guard {
    line: VecDeque<[f32; 2]>,
    peaks: VecDeque<(u64, f32)>,
    tick: u64,
    release: f32,
    gain: f32,
}
impl Guard {
    fn new(rate: f32) -> Self {
        let delay = (0.003 * rate).round() as usize;
        let mut line = VecDeque::with_capacity(delay + 1);
        line.resize(delay, [0.; 2]);
        Self {
            line,
            peaks: VecDeque::with_capacity(delay + 1),
            tick: 0,
            release: (-1. / (rate * 0.08)).exp(),
            gain: 1.,
        }
    }
    fn push(&mut self, pair: [f32; 2]) -> (f32, f32) {
        let peak = pair[0].abs().max(pair[1].abs());
        while self
            .peaks
            .front()
            .is_some_and(|p| p.0 + (self.line.len() as u64) < self.tick)
        {
            self.peaks.pop_front();
        }
        while self.peaks.back().is_some_and(|p| p.1 <= peak) {
            self.peaks.pop_back();
        }
        self.peaks.push_back((self.tick, peak));
        self.tick += 1;
        let limit = CEILING / self.peaks[0].1.max(CEILING);
        self.gain = limit.min(1. - (1. - self.gain) * self.release);
        self.line.push_back(pair);
        let [l, r] = self.line.pop_front().unwrap();
        (l * self.gain, r * self.gain)
    }
}

pub struct Remap {
    fft: Arc<dyn Fft<f32>>,
    ifft: Arc<dyn Fft<f32>>,
    scratch: Vec<C>,
    window: Vec<f32>,
    history: Vec<[f32; 2]>,
    ola: Vec<[f32; 2]>,
    spectrum: [Vec<C>; 2],
    wet: Vec<C>,
    cursor: usize,
    odd: bool,
    lo: usize,
    hi: usize,
    shift: usize,
    gain: [f32; 2],
    mode: Mode,
    step: f32,
    guard: Guard,
    gate_on: bool,
    gate: f32,
    compression: Option<Compression>,
}

impl Remap {
    pub fn new(
        options: Advanced,
        settings: LoweringSettings,
        config: &CompensationConfig,
        plan: &mut AppliedPlan,
    ) -> Result<Self, String> {
        let rate = plan.sample_rate as f32;
        if !matches!(plan.sample_rate, 44100 | 48000) {
            return Err("实验方案支持 44.1 或 48 kHz".into());
        }
        let step = rate / N as f32;
        let mut gain = [0.; 2];
        for (i, level) in [options.left_db, options.right_db].into_iter().enumerate() {
            if let Some(db) = level {
                if !config.has_ear(i == 0) || ![-18., -12., -6.].contains(&db) {
                    return Err("未测耳须关闭，副本电平应为 −18、−12 或 −6 dB".into());
                }
                gain[i] = 10f32.powf(db / 20.);
            }
        }
        if gain == [0., 0.] {
            return Err("至少开启一个已测耳".into());
        }
        let LoweringSettings {
            fmin,
            fmax,
            shift_hz,
        } = settings;
        let (lo, hi, shift, compression) = if options.mode == Mode::Compression {
            if fmin != 3000. || fmax != 8000. {
                return Err("压缩对照使用 3–8 kHz".into());
            }
            (
                (fmin / step).ceil() as usize,
                (fmax / step).floor() as usize,
                0,
                Some(Compression::new()),
            )
        } else {
            let target = fmin - shift_hz;
            if ![4000., 6000.].contains(&fmin)
                || fmax != fmin + 1000.
                || ![2000., 3000.].contains(&target)
                || target + 1000. >= fmin
            {
                return Err("窄带源区或目标区无效".into());
            }
            let lo = (fmin / step).ceil() as usize;
            let target_lo = (target / step).ceil() as usize;
            let shift = lo - target_lo;
            let hi = ((fmax / step).floor() as usize)
                .min(((target + 1000.) / step).floor() as usize + shift);
            plan.shift_hz = Some(shift as f32 * step);
            (lo, hi, shift, None)
        };
        plan.source_hz = Some([lo as f32 * step, hi as f32 * step]);
        let guard = Guard::new(rate);
        plan.delay_frames = N + guard.line.len();
        let mut planner = FftPlanner::new();
        let fft = planner.plan_fft_forward(N);
        let ifft = planner.plan_fft_inverse(N);
        let scratch = vec![
            C::default();
            fft.get_inplace_scratch_len()
                .max(ifft.get_inplace_scratch_len())
        ];
        Ok(Self {
            fft,
            ifft,
            scratch,
            guard,
            window: sqrt_hann(N),
            history: vec![[0.; 2]; N],
            ola: vec![[0.; 2]; N],
            spectrum: std::array::from_fn(|_| vec![C::default(); N]),
            wet: vec![C::default(); N],
            gate: 0.,
            gate_on: false,
            compression,
            cursor: 0,
            odd: false,
            lo,
            hi,
            shift,
            gain,
            mode: options.mode,
            step,
        })
    }

    pub fn process(&mut self, l: f32, r: f32) -> (f32, f32) {
        let i = self.cursor;
        let mut pair = self.history[i];
        for c in 0..2 {
            pair[c] += self.ola[i][c];
        }
        self.ola[i] = [0.; 2];
        self.history[i] = [l, r].map(|v| if v.is_finite() { v.clamp(-8., 8.) } else { 0. });
        self.cursor = (i + 1) % N;
        if self.cursor % H == 0 {
            self.frame();
        }
        self.guard.push(pair)
    }

    fn frame(&mut self) {
        for c in 0..2 {
            for i in 0..N {
                self.spectrum[c][i] =
                    C::new(self.history[(self.cursor + i) % N][c] * self.window[i], 0.);
            }
            self.fft
                .process_with_scratch(&mut self.spectrum[c], &mut self.scratch);
        }
        let mut envelope = 1.;
        if self.mode == Mode::Gated {
            let power = |lo: usize, hi: usize| {
                let total: f32 = self
                    .spectrum
                    .iter()
                    .flat_map(|s| &s[lo..=hi])
                    .map(|v| v.norm_sqr())
                    .sum();
                total / ((hi - lo + 1) * N * N) as f32
            };
            let high = power(self.lo, self.hi);
            let low = power(
                (500. / self.step).ceil() as usize,
                (2000. / self.step).floor() as usize,
            );
            // 0 dB attack / -3 dB release. OLA crossfades consecutive frame gains.
            self.gate_on = high > 1e-9 && high > low * if self.gate_on { 0.5 } else { 1. };
            self.gate = if self.gate_on {
                1.
            } else {
                (self.gate - 0.25).max(0.)
            };
            envelope = self.gate;
        }
        if let Some(compressor) = &mut self.compression {
            compressor.analyse(&self.spectrum, self.lo, self.hi, self.step);
        }
        let sign = if self.odd && self.shift % 2 == 1 {
            -1.
        } else {
            1.
        };
        for c in 0..2 {
            if self.gain[c] == 0. {
                continue;
            }
            self.wet.fill(C::default());
            if let Some(compressor) = &self.compression {
                compressor.replace(&self.spectrum[c], &mut self.wet, self.lo, self.hi);
            } else {
                for k in self.lo..=self.hi {
                    let edge = (k - self.lo).min(self.hi - k).min(2);
                    let weight = [0., 0.5, 1.][edge];
                    self.wet[k - self.shift] =
                        self.spectrum[c][k] * (weight * sign * self.gain[c] * envelope);
                }
            }
            for k in 1..H {
                self.wet[N - k] = self.wet[k].conj();
            }
            self.ifft
                .process_with_scratch(&mut self.wet, &mut self.scratch);
            for i in 0..N {
                self.ola[(self.cursor + i) % N][c] += self.wet[i].re * self.window[i] / N as f32;
            }
        }
        self.odd = !self.odd;
    }
}

// Experimental high-band replacement, 3 kHz knee, 2.5:1 above it.
// Lock adjacent bins to a common peak, retain inter-channel phase differences.
// Outputs a delta spectrum because the dry signal is already delayed in Remap.
struct Compression {
    prev: [Vec<C>; 2],
    angle: Vec<f32>,
    rotation: Vec<C>,
    dest: Vec<usize>,
    power: Vec<f32>,
    weights: Vec<f32>,
}
impl Compression {
    fn new() -> Self {
        Self {
            prev: std::array::from_fn(|_| vec![C::default(); H]),
            angle: vec![0.; H],
            rotation: vec![C::default(); H],
            dest: vec![0; H],
            power: vec![0.; H],
            weights: vec![0.; H],
        }
    }
    fn analyse(&mut self, s: &[Vec<C>; 2], lo: usize, hi: usize, step: f32) {
        use std::f32::consts::{PI, TAU};
        self.weights.fill(0.);
        for k in lo..=hi {
            self.power[k] = s[0][k].norm_sqr() + s[1][k].norm_sqr();
            let mut phase = C::default();
            let mut prior = 0.;
            for c in 0..2 {
                phase += s[c][k] * self.prev[c][k].conj();
                prior += self.prev[c][k].norm_sqr();
                self.prev[c][k] = s[c][k];
            }
            // Expected hop advance is pi*k. Reset phase on a strong onset.
            let residual = if k % 2 == 1 { -phase } else { phase };
            let measured = k as f32 + residual.arg() / PI;
            let mapped = 3000. / step + (measured - 3000. / step) / 2.5;
            self.angle[k] = if prior < 1e-10 || self.power[k] > prior * 16. {
                0.
            } else {
                (self.angle[k] + PI * (mapped - measured)) % TAU
            };
        }
        for k in lo..=hi {
            let peak = ((k - 2).max(lo)..=(k + 2).min(hi))
                .max_by(|a, b| self.power[*a].total_cmp(&self.power[*b]))
                .unwrap();
            let center = (3000. / step + (peak as f32 - 3000. / step) / 2.5).round() as usize;
            let target = (center + k - peak).max(lo);
            self.dest[k] = target;
            self.rotation[k] = C::from_polar(1., self.angle[peak]);
            self.weights[target] += self.power[k];
        }
    }
    fn replace(&self, src: &[C], out: &mut [C], lo: usize, hi: usize) {
        for k in lo..=hi {
            let target = self.dest[k];
            let edge = [0., 0.5, 1.][(k - lo).min(hi - k).min(2)];
            let w = (self.power[k] / self.weights[target].max(1e-20)).sqrt();
            out[target] += src[k] * self.rotation[k] * (w * edge);
        }
        // Remove the original high band; the replacement fades in at the knee.
        for k in lo..H {
            let fade = [0., 0.5, 1.][(k - lo).min(2)];
            out[k] -= src[k] * fade;
        }
        out[H] = -src[H];
    }
}

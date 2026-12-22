/**
 * 浏览器端方案一（增益补偿）三频段 WDRC + 5 ms 真峰值前瞻软限幅处理器。
 *
 * 与 `rust/hearlink-audio/src/wdrc.rs` 采用完全相同的分频点、LR4 系数、
 * RMS 包络软拐点压缩与前瞻限幅公式，确保浏览器试听、WAV 导出与桌面端实时引擎听感一致。
 */
import {
  effectiveGainDb,
  getGainComfortPreset,
  type CompensationConfig,
  type EarCompensation,
  type WdrcBandParams,
} from '@hearlink/domain';

class Biquad {
  private z1 = 0;
  private z2 = 0;

  constructor(
    private readonly b0: number,
    private readonly b1: number,
    private readonly b2: number,
    private readonly a1: number,
    private readonly a2: number,
  ) {}

  static butterworthLowpass(sampleRate: number, cutoffHz: number): Biquad {
    const w0 = 2 * Math.PI * Math.min(Math.max(cutoffHz / sampleRate, 1e-5), 0.45);
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / Math.SQRT2;
    const a0 = 1 + alpha;
    return new Biquad(
      ((1 - cosW0) * 0.5) / a0,
      (1 - cosW0) / a0,
      ((1 - cosW0) * 0.5) / a0,
      (-2 * cosW0) / a0,
      (1 - alpha) / a0,
    );
  }

  static butterworthHighpass(sampleRate: number, cutoffHz: number): Biquad {
    const w0 = 2 * Math.PI * Math.min(Math.max(cutoffHz / sampleRate, 1e-5), 0.45);
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / Math.SQRT2;
    const a0 = 1 + alpha;
    return new Biquad(
      ((1 + cosW0) * 0.5) / a0,
      -(1 + cosW0) / a0,
      ((1 + cosW0) * 0.5) / a0,
      (-2 * cosW0) / a0,
      (1 - alpha) / a0,
    );
  }

  process(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

class Lr4Filter {
  constructor(
    private readonly s1: Biquad,
    private readonly s2: Biquad,
  ) {}

  static lowpass(sampleRate: number, cutoffHz: number): Lr4Filter {
    return new Lr4Filter(
      Biquad.butterworthLowpass(sampleRate, cutoffHz),
      Biquad.butterworthLowpass(sampleRate, cutoffHz),
    );
  }

  static highpass(sampleRate: number, cutoffHz: number): Lr4Filter {
    return new Lr4Filter(
      Biquad.butterworthHighpass(sampleRate, cutoffHz),
      Biquad.butterworthHighpass(sampleRate, cutoffHz),
    );
  }

  process(x: number): number {
    return this.s2.process(this.s1.process(x));
  }
}

class WdrcBand {
  private envSq = 0;
  private readonly att: number;
  private readonly rel: number;
  private readonly slope: number;
  private readonly softGainDb: number;

  constructor(
    sampleRate: number,
    softGainDb: number,
    private readonly params: WdrcBandParams,
    private readonly kneeDb: number,
  ) {
    this.softGainDb = Math.max(0, Math.min(softGainDb, params.maxSoftGainDb));
    this.slope = params.ratio > 1 ? 1 - 1 / params.ratio : 0;
    this.att = Math.exp(-1 / Math.max(1, (sampleRate * params.attackMs) / 1000));
    this.rel = Math.exp(-1 / Math.max(1, (sampleRate * params.releaseMs) / 1000));
  }

  process(x: number): number {
    const v = x * x;
    if (v > this.envSq) {
      this.envSq = this.att * this.envSq + (1 - this.att) * v;
    } else {
      this.envSq = this.rel * this.envSq + (1 - this.rel) * v;
    }
    const rms = Math.sqrt(Math.max(this.envSq, 1e-24));
    const inDb = 20 * Math.log10(rms);

    const half = this.kneeDb * 0.5;
    const diff = inDb - this.params.thresholdDb;
    let reduction = 0;
    if (diff >= half) {
      reduction = this.slope * diff;
    } else if (diff > -half) {
      const t = diff + half;
      reduction = (this.slope * t * t) / (2 * this.kneeDb);
    }

    const dynGainDb = Math.max(0, this.softGainDb - reduction);
    return x * Math.pow(10, dynGainDb / 20);
  }
}

class LookaheadLimiter {
  private readonly delay: Float64Array;
  private readonly qIdx: Float64Array;
  private readonly qVal: Float64Array;
  private readonly cap: number;
  private readonly la: number;
  private readonly ceiling: number;
  private readonly softLimit: number;
  private readonly attC: number;
  private readonly relC: number;
  private pos = 0;
  private head = 0;
  private len = 0;
  private sampleIndex = 0;
  private gain = 1;

  constructor(sampleRate: number, lookaheadMs: number, ceilingDb: number, releaseMs = 80) {
    this.la = Math.max(1, Math.round((sampleRate * lookaheadMs) / 1000));
    this.cap = this.la + 2;
    this.delay = new Float64Array(this.la);
    this.qIdx = new Float64Array(this.cap);
    this.qVal = new Float64Array(this.cap);
    this.ceiling = Math.pow(10, ceilingDb / 20);
    this.softLimit = Math.pow(10, -0.2 / 20);
    this.attC = Math.exp(-4 / Math.max(1, this.la));
    this.relC = Math.exp(-1 / Math.max(1, (sampleRate * releaseMs) / 1000));
  }

  get delayFrames(): number {
    return this.la;
  }

  process(x: number): number {
    const delayed = this.delay[this.pos];
    this.delay[this.pos] = x;
    this.pos += 1;
    if (this.pos === this.la) this.pos = 0;

    const absX = Math.abs(x);
    const windowSize = this.la + 1;
    while (this.len > 0 && this.sampleIndex - this.qIdx[this.head] >= windowSize) {
      this.head = (this.head + 1) % this.cap;
      this.len -= 1;
    }
    while (this.len > 0) {
      const tail = (this.head + this.len - 1) % this.cap;
      if (this.qVal[tail] <= absX) {
        this.len -= 1;
      } else {
        break;
      }
    }
    const insertAt = (this.head + this.len) % this.cap;
    this.qIdx[insertAt] = this.sampleIndex;
    this.qVal[insertAt] = absX;
    this.len += 1;
    this.sampleIndex += 1;

    const winPeak = this.qVal[this.head];
    const needed = Math.min(1, this.ceiling / Math.max(winPeak, 1e-12));
    if (needed < this.gain) {
      this.gain = this.attC * this.gain + (1 - this.attC) * needed;
    } else {
      this.gain = this.relC * this.gain + (1 - this.relC) * needed;
    }

    let y = delayed * this.gain;
    const absY = Math.abs(y);
    if (absY > this.softLimit) {
      const span = 1 - this.softLimit;
      y = Math.sign(y) * (this.softLimit + span * Math.tanh((absY - this.softLimit) / span));
    }
    return y;
  }
}

function processSingleEar(
  input: Float32Array,
  ear: EarCompensation | null,
  sampleRate: number,
  config: CompensationConfig,
): Float32Array {
  const output = new Float32Array(input.length);
  if (!ear) {
    output.set(input);
    return output;
  }

  const preset = getGainComfortPreset(config.gainComfort);
  const [f1, f2] = preset.crossoverHz;
  const g250 = effectiveGainDb(ear, 250, sampleRate);
  const g500 = effectiveGainDb(ear, 500, sampleRate);
  const g1k = effectiveGainDb(ear, 1000, sampleRate);
  const g2k = effectiveGainDb(ear, 2000, sampleRate);
  const g4k = effectiveGainDb(ear, 4000, sampleRate);
  const g8k = effectiveGainDb(ear, 8000, sampleRate);

  const lp1 = Lr4Filter.lowpass(sampleRate, f1);
  const hp1 = Lr4Filter.highpass(sampleRate, f1);
  const lowAlignLp2 = Lr4Filter.lowpass(sampleRate, f2);
  const lowAlignHp2 = Lr4Filter.highpass(sampleRate, f2);
  const midLp2 = Lr4Filter.lowpass(sampleRate, f2);
  const highHp2 = Lr4Filter.highpass(sampleRate, f2);

  const lowBand = new WdrcBand(sampleRate, 0.5 * (g250 + g500), preset.bands.low, preset.kneeDb);
  const midBand = new WdrcBand(sampleRate, g1k, preset.bands.mid, preset.kneeDb);
  const highBand = new WdrcBand(sampleRate, (g2k + g4k + g8k) / 3, preset.bands.high, preset.kneeDb);
  const limiter = new LookaheadLimiter(sampleRate, preset.lookaheadMs, preset.limiterCeilingDb);

  const delay = limiter.delayFrames;
  const total = input.length + delay;
  for (let i = 0; i < total; i += 1) {
    const x = i < input.length ? input[i] : 0;
    const low = lp1.process(x);
    const midHigh = hp1.process(x);
    const lowAligned = lowAlignLp2.process(low) + lowAlignHp2.process(low);
    const mid = midLp2.process(midHigh);
    const high = highHp2.process(midHigh);
    const y = limiter.process(lowBand.process(lowAligned) + midBand.process(mid) + highBand.process(high));
    if (i >= delay) {
      output[i - delay] = y;
    }
  }
  return output;
}

/** 对整段 AudioBuffer 执行双耳 3 频段 WDRC + 5 ms 前瞻限幅，并自动对齐前导延迟。 */
export function renderWdrcBuffer(buffer: AudioBuffer, config: CompensationConfig): AudioBuffer {
  const sampleRate = buffer.sampleRate;
  const length = buffer.length;
  const leftIn = buffer.getChannelData(0);
  const rightIn = buffer.numberOfChannels >= 2 ? buffer.getChannelData(1) : leftIn;

  const leftOut = processSingleEar(leftIn, config.ears.LEFT, sampleRate, config);
  const rightOut = processSingleEar(rightIn, config.ears.RIGHT, sampleRate, config);

  const rendered = new AudioBuffer({ numberOfChannels: 2, length, sampleRate });
  rendered.getChannelData(0).set(leftOut);
  rendered.getChannelData(1).set(rightOut);
  return rendered;
}

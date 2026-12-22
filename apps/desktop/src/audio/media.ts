/** 生成对数扫频测试音（默认 100 Hz → 8 kHz），便于在无外部素材时验证补偿效果。 */
export function createSweepBuffer(
  context: BaseAudioContext,
  options?: { seconds?: number; startHz?: number; endHz?: number; amplitude?: number },
): AudioBuffer {
  const seconds = options?.seconds ?? 6;
  const startHz = options?.startHz ?? 100;
  const endHz = options?.endHz ?? 8000;
  const amplitude = options?.amplitude ?? 0.35;

  const sampleRate = context.sampleRate;
  const length = Math.floor(seconds * sampleRate);
  const buffer = context.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  const ratio = Math.log(endHz / startHz);
  const attackSamples = Math.floor(0.02 * sampleRate);
  const releaseSamples = Math.floor(0.05 * sampleRate);
  let phase = 0;

  for (let index = 0; index < length; index += 1) {
    const progress = index / length;
    const frequency = startHz * Math.exp(ratio * progress);
    phase += (2 * Math.PI * frequency) / sampleRate;

    const attack = Math.min(1, index / attackSamples);
    const release = Math.min(1, (length - index) / releaseSamples);
    data[index] = amplitude * Math.sin(phase) * attack * release;
  }

  return buffer;
}

export async function decodeAudioFile(context: AudioContext, file: File): Promise<AudioBuffer> {
  const arrayBuffer = await file.arrayBuffer();
  return context.decodeAudioData(arrayBuffer);
}

export interface PlaybackController {
  stop(): void;
  setEnhanced(enabled: boolean): void;
}

/** 已裁掉 DSP 延迟的两个缓冲同时起播。系统接管时只播放干声。 */
export function playComparison(
  context: AudioContext,
  original: AudioBuffer,
  processed: AudioBuffer | null,
  options: { enhanced: boolean; loop: boolean; onEnded: () => void },
): PlaybackController {
  const sources = (processed ? [original, processed] : [original]).map((buffer, index) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = options.loop;
    const gain = context.createGain();
    gain.gain.value = !processed || options.enhanced === (index === 1) ? 1 : 0;
    source.connect(gain).connect(context.destination);
    return { source, gain };
  });
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    for (const { source, gain } of sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
      gain.disconnect();
    }
  }
  sources[0].source.onended = () => {
    stop();
    options.onEnded();
  };
  const startAt = context.currentTime + 0.03;
  for (const { source } of sources) source.start(startAt);
  return {
    stop,
    setEnhanced(enabled) {
      if (!processed || stopped) return;
      const now = context.currentTime;
      sources[0].gain.gain.setTargetAtTime(enabled ? 0 : 1, now, 0.01);
      sources[1].gain.gain.setTargetAtTime(enabled ? 1 : 0, now, 0.01);
    },
  };
}

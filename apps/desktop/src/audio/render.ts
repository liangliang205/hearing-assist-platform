import { getGainComfortPreset, type CompensationConfig, type ProcessingScheme } from '@hearlink/domain';
import { renderWdrcBuffer } from './wdrc';
import { describePlan, isDesktopShell } from '../desktop/systemEngine';
import { renderNative } from '../desktop/render';

/** 试听和导出共用配置快照。原音开关仅影响播放。 */
export async function renderEnhancedBuffer(
  buffer: AudioBuffer,
  config: CompensationConfig,
  scheme: ProcessingScheme = 'gain',
  signal?: AbortSignal,
): Promise<{ buffer: AudioBuffer; description: string }> {
  signal?.throwIfAborted();
  if (buffer.numberOfChannels > 2) throw new Error('暂仅支持单声道和立体声音频');
  if (isDesktopShell()) {
    if (config.frequencyLowering.enabled !== (scheme === 'frequencyLowering')) {
      throw new Error('所选方案和音频配置不一致');
    }
    const result = await renderNative(buffer, config, signal);
    return { buffer: result.buffer, description: describePlan(result.plan) };
  }
  if (scheme !== 'gain') throw new Error('频率重映射需要桌面版');
  const rendered = renderWdrcBuffer(buffer, config);
  signal?.throwIfAborted();
  const comfort = getGainComfortPreset(config.gainComfort);
  return { buffer: rendered, description: `浏览器增益补偿 · ${comfort.shortLabel}` };
}

/** 把 AudioBuffer 编码为 16-bit PCM WAV。 */
export function encodeWav(buffer: AudioBuffer): Blob {
  const channels = buffer.numberOfChannels;
  const frames = buffer.length;
  const sampleRate = buffer.sampleRate;
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeString = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  const channelData: Float32Array[] = [];
  for (let channel = 0; channel < channels; channel += 1) {
    channelData.push(buffer.getChannelData(channel));
  }

  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const sample = Math.max(-1, Math.min(1, channelData[channel][frame]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export interface ProcessedFile {
  name: string;
  blob: Blob;
  durationSeconds: number;
  description: string;
}

/** 读取本地音频文件 → 双耳处理 → 输出 WAV。 */
export async function processAudioFile(
  file: File,
  config: CompensationConfig,
  scheme: ProcessingScheme = 'gain',
  signal?: AbortSignal,
): Promise<ProcessedFile> {
  signal?.throwIfAborted();
  const arrayBuffer = await file.arrayBuffer();
  const decodeContext = new AudioContext();
  try {
    const decoded = await decodeContext.decodeAudioData(arrayBuffer);
    const { buffer, description } = await renderEnhancedBuffer(decoded, config, scheme, signal);
    const suffix =
      scheme === 'gain'
        ? `增益补偿-${getGainComfortPreset(config.gainComfort).shortLabel}`
        : '频率重映射';
    return {
      name: `${file.name.replace(/\.[^.]+$/, '')}-${suffix}.wav`,
      blob: encodeWav(buffer),
      description,
      durationSeconds: decoded.duration,
    };
  } finally {
    await decodeContext.close();
  }
}

export function isAudioFile(file: File): boolean {
  if (file.type.startsWith('audio/')) return true;
  return /\.(wav|mp3|flac|ogg|m4a|aac|opus|wma)$/i.test(file.name);
}

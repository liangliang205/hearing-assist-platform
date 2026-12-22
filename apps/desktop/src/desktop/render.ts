import type { CompensationConfig } from '@hearlink/domain';
import type { AppliedPlan } from './systemEngine';

// Tauri raw IPC. Each block has a little-endian (jobId, frameOffset) header.
// The Rust pipeline keeps overlap, filter state and delay across blocks.
export async function renderNative(
  input: AudioBuffer,
  config: CompensationConfig,
  signal?: AbortSignal,
): Promise<{ buffer: AudioBuffer; plan: AppliedPlan }> {
  const { invoke } = await import('@tauri-apps/api/core');
  const { length, sampleRate: rate, numberOfChannels: channels } = input;
  signal?.throwIfAborted();
  const [id, plan] = await invoke<[number, AppliedPlan]>('render_begin', {
    config, rate, channels, length,
  });
  try {
    const buffer = new AudioBuffer({ length, sampleRate: rate, numberOfChannels: 2 });
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    const src = Array.from({ length: channels }, (_, i) => input.getChannelData(i));
    let written = 0;
    const block = 65536;
    for (let offset = 0; offset < length; offset += block) {
      signal?.throwIfAborted();
      const count = Math.min(block, length - offset);
      const packet = new ArrayBuffer(8 + count * channels * 4);
      new Uint32Array(packet, 0, 2).set([id, offset]);
      const samples = new Float32Array(packet, 8);
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < channels; c++) samples[i * channels + c] = src[c][offset + i];
      }
      const raw = await invoke<ArrayBuffer>('render_chunk', packet);
      signal?.throwIfAborted();
      if (!(raw instanceof ArrayBuffer) || raw.byteLength % 8 !== 0) throw new Error('无效的音频响应');
      const stereo = new Float32Array(raw);
      for (let i = 0; i < stereo.length; i += 2) {
        left[written] = stereo[i];
        right[written++] = stereo[i + 1];
      }
    }
    if (written !== length) throw new Error('渲染长度不一致，已取消输出');
    return { buffer, plan };
  } finally {
    await invoke('render_end', { id });
  }
}

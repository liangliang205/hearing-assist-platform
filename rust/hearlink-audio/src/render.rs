//! Stateful offline adapter. One immutable configuration per decoded file.
use crate::{
    lowering::{AppliedPlan, Pipeline},
    profile::CompensationConfig,
};

pub const MAX_FRAMES: usize = 65536;

pub struct Renderer {
    pipeline: Pipeline,
    channels: usize,
    length: usize,
    consumed: usize,
    skip: usize,
}

impl Renderer {
    pub fn new(
        config: &CompensationConfig,
        rate: u32,
        channels: usize,
        length: usize,
    ) -> Result<Self, String> {
        if !(1..=2).contains(&channels) || length == 0 || length > u32::MAX as usize {
            return Err("请选择非空的单声道或立体声音频".into());
        }
        let pipeline = Pipeline::for_render(config, rate as f32)?;
        let skip = pipeline.plan.delay_frames;
        Ok(Self {
            pipeline,
            channels,
            length,
            consumed: 0,
            skip,
        })
    }

    pub fn plan(&self) -> AppliedPlan {
        self.pipeline.plan
    }

    /// Interleaved little-endian float32 in, stereo float32 out. No padding between blocks.
    pub fn process(&mut self, offset: usize, pcm: &[u8]) -> Result<Vec<u8>, String> {
        let stride = self.channels * 4;
        let frames = pcm.len() / stride;
        if offset != self.consumed
            || frames == 0
            || frames > MAX_FRAMES
            || pcm.len() % stride != 0
            || frames > self.length - self.consumed
        {
            return Err("音频块位置或长度错误".into());
        }
        let read = |bytes: &[u8]| f32::from_le_bytes(bytes[..4].try_into().unwrap());
        if pcm.chunks_exact(4).any(|s| !read(s).is_finite()) {
            return Err("音频包含无效样本".into());
        }
        self.consumed += frames;
        let tail = if self.consumed == self.length {
            self.plan().delay_frames
        } else {
            0
        };
        let mut output = Vec::with_capacity((frames + tail).saturating_sub(self.skip) * 8);
        let input = pcm
            .chunks_exact(stride)
            .map(|pair| (read(pair), read(&pair[stride - 4..])));
        for (l, r) in input.chain(std::iter::repeat((0.0, 0.0)).take(tail)) {
            let (left, right) = self.pipeline.process_frame(l, r);
            if self.skip > 0 {
                self.skip -= 1;
                continue;
            }
            if !left.is_finite() || !right.is_finite() {
                return Err("处理结果异常，已停止渲染".into());
            }
            output.extend_from_slice(&left.to_le_bytes());
            output.extend_from_slice(&right.to_le_bytes());
        }
        Ok(output)
    }
}

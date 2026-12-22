//! Accelerated callback simulation. No audio devices, no sleep.
use hearlink_audio::{
    hotswap::HotSwap,
    lowering::Pipeline,
    profile::{Advanced, CompensationConfig, Mode},
};
use std::time::Instant;
fn main() {
    let mut config: CompensationConfig =
        serde_json::from_str(include_str!("../sample-profile-lowering.json")).unwrap();
    let profile = config.frequency_lowering.as_mut().unwrap();
    profile.fmax = Some(5000.);
    profile.advanced = Some(Advanced {
        mode: Mode::Narrow,
        left_db: Some(-12.),
        right_db: Some(-6.),
    });
    let hot = HotSwap::new();
    let mut pipeline = Some(Pipeline::try_new(&config, 48000.).unwrap());
    const BLOCK: usize = 256;
    const BLOCKS: usize = 1800 * 48000 / BLOCK;
    let mut times = Vec::with_capacity(BLOCKS);
    let mut peak = 0f32;
    let mut swaps = 0;
    let mut seed = 7u32;
    let mut samples = [[0.; 2]; BLOCK];
    for b in 0..BLOCKS {
        if b % 938 == 0 {
            config.revision += 1;
            config
                .frequency_lowering
                .as_mut()
                .unwrap()
                .advanced
                .as_mut()
                .unwrap()
                .mode = if config.revision % 2 == 0 {
                Mode::Narrow
            } else {
                Mode::Gated
            };
            hot.drain_retired();
            hot.publish(Pipeline::try_new(&config, 48000.).unwrap())
                .unwrap();
        }
        for pair in &mut samples {
            for v in pair {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                *v = (seed as i32 as f32) / (i32::MAX as f32);
            }
        }
        let start = Instant::now();
        if hot.poll(&mut pipeline) {
            swaps += 1;
        }
        let chain = pipeline.as_mut().unwrap();
        for [l, r] in samples {
            let (a, b) = chain.process_frame(l, r);
            assert!(a.is_finite() && b.is_finite());
            peak = peak.max(a.abs()).max(b.abs());
        }
        times.push(start.elapsed().as_nanos());
    }
    times.sort_unstable();
    assert!(peak <= 0.89126 && peak > 0.1);
    println!("1800s / 48kHz / 256f | {BLOCKS} blocks | {swaps} swaps | peak {peak} | p50/p99/max ns: {} {} {} | >5.333ms: {}", times[BLOCKS/2],times[BLOCKS*99/100],times[BLOCKS-1],times.iter().filter(|&&t|t>5333333).count());
}

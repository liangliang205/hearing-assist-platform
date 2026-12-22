use hearlink_audio::{
    lowering::Pipeline,
    profile::{Advanced, CompensationConfig, Mode},
    render::Renderer,
};
fn profile(mode: Mode) -> CompensationConfig {
    let mut cfg: CompensationConfig =
        serde_json::from_str(include_str!("../sample-profile-lowering.json")).unwrap();
    let f = cfg.frequency_lowering.as_mut().unwrap();
    f.fmax = Some(5000.);
    f.advanced = Some(Advanced {
        mode,
        left_db: Some(-12.),
        right_db: None,
    });
    cfg
}
fn sine(i: usize, hz: f32, rate: u32) -> f32 {
    (std::f64::consts::TAU * i as f64 * hz as f64 / rate as f64).sin() as f32
}
fn render(
    cfg: &CompensationConfig,
    rate: u32,
    signal: impl Fn(usize) -> [f32; 2],
) -> Vec<[f32; 2]> {
    let len = rate as usize;
    let mut offline = Renderer::new(cfg, rate, 2, len).unwrap();
    let mut realtime = Pipeline::try_new(cfg, rate as f32).unwrap();
    let delay = offline.plan().delay_frames;
    let mut data = Vec::new();
    for i in (0..len).step_by(739) {
        let packet: Vec<_> = (i..(i + 739).min(len))
            .flat_map(&signal)
            .flat_map(f32::to_le_bytes)
            .collect();
        let block = offline.process(i, &packet).unwrap();
        data.extend(block.chunks_exact(8).map(|p| {
            [
                f32::from_le_bytes(p[..4].try_into().unwrap()),
                f32::from_le_bytes(p[4..].try_into().unwrap()),
            ]
        }));
    }
    assert_eq!(data.len(), len);
    for i in 0..len + delay {
        let [l, r] = if i < len { signal(i) } else { [0.; 2] };
        let (a, b) = realtime.process_frame(l, r);
        if i >= delay {
            assert_eq!([a, b], data[i - delay]);
        }
    }
    data
}
fn amplitude(data: &[[f32; 2]], hz: f32, rate: u32) -> f32 {
    let mut sum = [0.; 2];
    for i in 4096..data.len() - 4096 {
        let phase = std::f64::consts::TAU * i as f64 * hz as f64 / rate as f64;
        sum[0] += phase.sin() * data[i][0] as f64;
        sum[1] += phase.cos() * data[i][0] as f64;
    }
    (2. * sum[0].hypot(sum[1]) / (data.len() - 8192) as f64) as f32
}
#[test]
fn aligned_unprocessed_ear_and_quantized_target() {
    for rate in [44100, 48000] {
        let cfg = profile(Mode::Narrow);
        let plan = Renderer::new(&cfg, rate, 2, 1).unwrap().plan();
        let shift = plan.shift_hz.unwrap();
        let [lo, hi] = plan.source_hz.unwrap();
        assert!(lo >= 4000. && hi <= 5000. && lo - shift >= 2000. && hi - shift <= 3000.);
        let input = |i| [0.2 * sine(i, 4500., rate), 0.1 * sine(i, 790., rate)];
        let data = render(&cfg, rate, input);
        assert!(data.iter().enumerate().all(|(i, v)| v[1] == input(i)[1]));
        assert!((amplitude(&data, 4500. - shift, rate) - 0.05024).abs() < 0.002);
    }
}
#[test]
fn linked_guard_and_invalid_settings() {
    let mut cfg = profile(Mode::Narrow);
    let data = render(
        &cfg,
        48000,
        |i| if i % 2000 == 0 { [1.5, 1.] } else { [0.; 2] },
    );
    assert!(data.iter().flatten().all(|v| v.abs() <= 0.89126));
    assert!(data[0][1] < 0.8);
    cfg.ears.left = None;
    assert!(Renderer::new(&cfg, 48000, 2, 1).is_err());
    assert!(Renderer::new(&profile(Mode::Narrow), 32000, 2, 1).is_err());
}

#[test]
fn gate_rejects_low_dominant_frames_and_passes_highs() {
    let cfg = profile(Mode::Gated);
    for (low, expected) in [(0.4, 0.), (0., 0.05)] {
        let data = render(&cfg, 48000, |i| {
            [0.2 * sine(i, 4500., 48000), low * sine(i, 900., 48000)]
        });
        let output = amplitude(&data, 2484.375, 48000);
        assert!((output - expected).abs() < 0.002, "{output}");
    }
}
#[test]
fn offline_compression_preserves_low_and_replaces_high() {
    let mut cfg = profile(Mode::Compression);
    let f = cfg.frequency_lowering.as_mut().unwrap();
    f.fmin = Some(3000.);
    f.fmax = Some(8000.);
    f.shift_hz = None;
    assert!(Pipeline::try_new(&cfg, 48000.).is_err());
    for rate in [44100, 48000] {
        let mut r = Renderer::new(&cfg, rate, 1, rate as usize).unwrap();
        let pcm: Vec<_> = (0..rate as usize)
            .flat_map(|i| (0.2 * sine(i, 6000., rate) + 0.1 * sine(i, 900., rate)).to_le_bytes())
            .collect();
        let bytes = r.process(0, &pcm).unwrap();
        let data: Vec<_> = bytes
            .chunks_exact(8)
            .map(|p| {
                [
                    f32::from_le_bytes(p[..4].try_into().unwrap()),
                    f32::from_le_bytes(p[4..].try_into().unwrap()),
                ]
            })
            .collect();
        assert_eq!(data.len(), rate as usize);
        let shifted = amplitude(&data, 4200., rate);
        eprintln!("rate={rate} 4200 Hz amplitude={shifted}");
        assert!(shifted > 0.09);
        assert!(amplitude(&data, 6000., rate) < 0.002);
        assert!((amplitude(&data, 900., rate) - 0.1).abs() < 0.002);
        assert!(data
            .iter()
            .enumerate()
            .all(|(i, p)| p[1] == 0.2 * sine(i, 6000., rate) + 0.1 * sine(i, 900., rate)));
    }
}

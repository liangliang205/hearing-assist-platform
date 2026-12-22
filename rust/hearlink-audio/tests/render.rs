use hearlink_audio::{
    lowering::{Pipeline, FFT_SIZE},
    profile::CompensationConfig,
    render::{Renderer, MAX_FRAMES},
    wdrc::lookahead_frames,
};

fn config() -> CompensationConfig {
    serde_json::from_str(include_str!("../sample-profile-lowering.json")).unwrap()
}

fn render(
    cfg: &CompensationConfig,
    rate: u32,
    channels: usize,
    pcm: &[f32],
    block: usize,
) -> Vec<f32> {
    let mut renderer = Renderer::new(cfg, rate, channels, pcm.len() / channels).unwrap();
    let mut output = Vec::new();
    for (n, chunk) in pcm.chunks(block * channels).enumerate() {
        let bytes: Vec<_> = chunk.iter().flat_map(|v| v.to_le_bytes()).collect();
        let raw = renderer.process(n * block, &bytes).unwrap();
        output.extend(
            raw.chunks_exact(4)
                .map(|s| f32::from_le_bytes(s.try_into().unwrap())),
        );
    }
    assert_eq!(output.len(), pcm.len() / channels * 2);
    output
}

#[test]
fn realtime_and_offline_are_sample_identical() {
    for rate in [44100, 48000] {
        let mut cfg = config();
        cfg.revision = 12345;
        for mode in ["shift", "eq", "dry"] {
            cfg.bypass = mode == "dry";
            cfg.frequency_lowering.as_mut().unwrap().enabled = mode == "shift";
            let mut realtime = Pipeline::try_new(&cfg, rate as f32).unwrap();
            let delay = match mode {
                "shift" => FFT_SIZE,
                "eq" => lookahead_frames(rate as f32),
                _ => 0,
            };
            assert_eq!(realtime.plan.revision, 12345);
            assert_eq!(realtime.plan.delay_frames, delay);
            let input: Vec<_> = (0..131115)
                .flat_map(|i| {
                    [
                        (i as f32 * 0.831).sin() * 0.3,
                        (i as f32 * 0.046).cos() * 0.1,
                    ]
                })
                .collect();
            let expected: Vec<_> = input
                .chunks_exact(2)
                .map(|v| (v[0], v[1]))
                .chain(std::iter::repeat((0., 0.)).take(delay))
                .map(|(l, r)| realtime.process_frame(l, r))
                .skip(delay)
                .flat_map(|(l, r)| [l, r])
                .collect();
            for block in [257, 1024, MAX_FRAMES] {
                let actual = render(&cfg, rate, 2, &input, block);
                assert!(actual == expected, "rate={rate} mode={mode} block={block}");
            }
        }
    }
}

#[test]
fn mono_and_short_files_preserve_edges() {
    for len in [1, 31, 511, 512, 513, 1023, 1024, 1025, 4097] {
        let mut mono = vec![0.; len];
        mono[0] = 0.25;
        mono[len - 1] = 0.25;
        let output = render(&config(), 48000, 1, &mono, 127);
        assert!(output.chunks_exact(2).all(|v| v[0] == v[1]));
        assert!(output[0] > 0.15 && output[2 * len - 2] > 0.15, "len={len}");
    }
}

#[test]
fn original_and_quantized_copy_only_on_left() {
    let cfg = config();
    let plan = Renderer::new(&cfg, 48000, 2, 48000).unwrap().plan();
    assert_eq!(plan.shift_hz, Some(2015.625));
    let tone = |i: usize, hz: f64| std::f64::consts::TAU * i as f64 * hz / 48000.;
    let pcm: Vec<_> = (0..48000)
        .flat_map(|i| [0.2 * tone(i, 6000.).sin() as f32, 0.])
        .collect();
    let output = render(&cfg, 48000, 2, &pcm, 857);
    assert!(output.chunks_exact(2).all(|s| s[1] == 0.));
    let amplitude = |hz| {
        let (mut x, mut y) = (0., 0.);
        for i in 2048..43008 {
            let s = output[i * 2] as f64;
            x += s * tone(i, hz).sin();
            y += s * tone(i, hz).cos();
        }
        x.hypot(y) / 20480.
    };
    assert!((amplitude(6000.) - 0.2).abs() < 0.001);
    assert!((amplitude(3984.375) - 0.14).abs() < 0.001);
    assert!(amplitude(1000.) < 0.001);
}

#[test]
fn invalid_mapping_never_falls_back_to_eq() {
    for (min, shift) in [
        (8000., None),
        (2000., None),
        (4000., Some(0.)),
        (4000., Some(4000.)),
    ] {
        let mut cfg = config();
        let params = cfg.frequency_lowering.as_mut().unwrap();
        params.fmin = Some(min);
        params.shift_hz = shift;
        assert!(Pipeline::try_new(&cfg, 48000.).is_err());
        assert!(Renderer::new(&cfg, 48000, 2, 8).is_err());
        cfg.bypass = true;
        assert!(Pipeline::try_new(&cfg, 48000.).unwrap().is_bypass());
    }
}

#[test]
fn malformed_packets_do_not_advance_state() {
    let cfg = config();
    for (rate, ch, len) in [(48000, 0, 4), (48000, 6, 10), (48000, 2, 0), (8000, 1, 5)] {
        assert!(Renderer::new(&cfg, rate, ch, len).is_err());
    }
    let mut r = Renderer::new(&cfg, 48000, 1, 1).unwrap();
    assert!(r.process(1, &[0; 4]).is_err());
    assert!(r.process(0, &[0; 3]).is_err());
    assert!(r.process(0, &[0; 8]).is_err());
    assert!(r.process(0, &f32::NAN.to_le_bytes()).is_err());
    assert_eq!(r.process(0, &[0; 4]).unwrap(), vec![0; 8]);
    assert!(r.process(0, &[0; 4]).is_err());
}

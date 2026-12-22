use hearlink_audio::{lowering::AppliedPlan, profile::CompensationConfig, render::Renderer};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    State,
};

#[derive(Default)]
pub struct Jobs(Mutex<HashMap<u32, (Instant, Arc<Mutex<Renderer>>)>>);

#[tauri::command]
pub fn render_begin(
    jobs: State<'_, Jobs>,
    config: CompensationConfig,
    rate: u32,
    channels: usize,
    length: usize,
) -> Result<(u32, AppliedPlan), String> {
    let renderer = Renderer::new(&config, rate, channels, length)?;
    let plan = renderer.plan();
    let mut table = jobs.0.lock().map_err(|_| "任务队列异常")?;
    table.retain(|_, (last, _)| last.elapsed() < Duration::from_secs(300));
    if table.len() >= 16 {
        return Err("渲染任务过多，请稍后重试".into());
    }
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    table.insert(id, (Instant::now(), Arc::new(Mutex::new(renderer))));
    Ok((id, plan))
}

#[tauri::command]
pub async fn render_chunk(jobs: State<'_, Jobs>, request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要二进制音频块".into());
    };
    if bytes.len() < 8 {
        return Err("缺少音频块头".into());
    }
    let id = u32::from_le_bytes(bytes[..4].try_into().unwrap());
    let offset = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let job = {
        let mut table = jobs.0.lock().map_err(|_| "任务队列异常")?;
        let (last, job) = table.get_mut(&id).ok_or("渲染任务已结束")?;
        *last = Instant::now();
        job.clone()
    };
    let output = job
        .lock()
        .map_err(|_| "渲染状态异常")?
        .process(offset, &bytes[8..])?;
    Ok(Response::new(output))
}

#[tauri::command]
pub fn render_end(jobs: State<'_, Jobs>, id: u32) -> Result<(), String> {
    jobs.0.lock().map_err(|_| "任务队列异常")?.remove(&id);
    Ok(())
}

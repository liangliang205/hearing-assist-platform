//! Isolated WebView2 smoke test. No tray, playback, profile, DB or device takeover.
#[path = "../src/render.rs"]
mod render;

#[tauri::command]
fn smoke_result(app: tauri::AppHandle, ok: bool, details: String) {
    println!("{details}");
    app.exit(if ok { 0 } else { 1 });
}

fn main() {
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = "cn.edu.lingnan.hearlink.render-test".into();
    config.build.dev_url = Some("http://127.0.0.1:5189".parse().unwrap());
    config.app.windows.clear();
    tauri::Builder::default()
        .manage(render::Jobs::default())
        .invoke_handler(tauri::generate_handler![
            render::render_begin,
            render::render_chunk,
            render::render_end,
            smoke_result
        ])
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(
                app,
                "smoke",
                tauri::WebviewUrl::App("tests/render.html".into()),
            )
            .visible(false)
            .build()?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(45));
                eprintln!("WebView render smoke test timed out");
                handle.exit(1);
            });
            Ok(())
        })
        .run(context)
        .expect("WebView smoke test failed");
}

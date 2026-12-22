fn main() {
    tauri_build::build();
    // Tauri links the Windows manifest only into binaries by default. The
    // WebView smoke example also needs Common Controls v6 (TaskDialogIndirect).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let out = std::env::var("OUT_DIR").unwrap();
        println!("cargo:rustc-link-arg-examples={out}/resource.lib");
    }
}

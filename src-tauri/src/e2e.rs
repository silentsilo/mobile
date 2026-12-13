//! End-to-end test builds (`--features e2e`) of the real app, run on an
//! emulator or simulator: every command answered is appended to `calls.txt`
//! in the app's data folder, where the runner reads it for
//! `scripts/coverage-map.mjs`. Debug builds only.

#[cfg(not(debug_assertions))]
compile_error!("the e2e build is for debug builds only");

use tauri::Manager;

pub fn recording<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    use std::io::Write;
    static FILE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    move |invoke| {
        let dir = invoke
            .message
            .webview_ref()
            .app_handle()
            .path()
            .app_data_dir();
        if let Ok(dir) = dir {
            let _guard = FILE.lock();
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("calls.txt"))
            {
                let _ = writeln!(file, "{}", invoke.message.command());
            }
        }
        handler(invoke)
    }
}

/// A line in `calls.txt` for something that is not a command: the app
/// leaving or coming back, a step of a confirmation. Read with the calls.
pub fn note<R: tauri::Runtime>(app: &tauri::AppHandle<R>, what: &str) {
    use std::io::Write;
    if let Ok(dir) = app.path().app_data_dir()
        && let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("calls.txt"))
    {
        let _ = writeln!(file, "# {what}");
    }
}

/// Every panic written to `calls.txt` too: a command that panics never
/// answers, and the screen only spins.
pub fn note_panics<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("calls.txt"))
        {
            let _ = writeln!(file, "# panic: {info}");
        }
        previous(info);
    }));
}

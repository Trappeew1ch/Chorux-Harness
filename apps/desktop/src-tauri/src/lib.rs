use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent};

mod local_runtime;

struct ServerProcess(Mutex<Option<Child>>);

fn server_up() -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], 4317).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(180)).is_ok()
}

fn sidecar_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [dir.join("chorux-server"), dir.join("chorux-server-aarch64-apple-darwin"), dir.join("chorux-server-x86_64-apple-darwin")] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }
    if let Ok(resources) = app.path().resource_dir() {
        for name in ["chorux-server", "binaries/chorux-server", "binaries/chorux-server-aarch64-apple-darwin", "binaries/chorux-server-x86_64-apple-darwin"] {
            let candidate = resources.join(name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

fn dev_root() -> Option<PathBuf> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest.parent().and_then(|p| p.parent()).map(|p| p.to_path_buf())
}

/// Start the bundled sidecar in release, or the local Bun server in development.
fn spawn_server(app: &tauri::AppHandle) -> Result<Option<Child>, String> {
    if server_up() {
        return Ok(None);
    }
    let data_dir = app.path().app_data_dir().map_err(|e| format!("app data dir: {e}"))?;
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("app data dir: {e}"))?;
    let local_payload = local_runtime::verified_payload(&data_dir);
    let local_ui = local_payload.as_ref().map(|(_, ui)| ui.clone());
    let mut command = if let Some(sidecar) = local_payload.map(|(server, _)| server).or_else(|| sidecar_path(app)) {
        Command::new(sidecar)
    } else {
        let root = dev_root().ok_or_else(|| "cannot locate the Chorux project root for the dev server".to_string())?;
        let mut cmd = Command::new("bun");
        cmd.arg("apps/server/src/index.ts").current_dir(root);
        cmd
    };

    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    let workspace = PathBuf::from(&home).join("Documents").join("Chorux");
    std::fs::create_dir_all(&workspace).ok();

    command
        .env("CHORUX_HOST", "127.0.0.1")
        .env("CHORUX_PORT", "4317")
        .env("CHORUX_CWD", workspace)
        .env("CHORUX_DATA_DIR", data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if let Some(ui) = local_ui.or_else(|| app.path().resource_dir().ok().map(|resources| resources.join("ui"))) {
        if ui.exists() {
            command.env("CHORUX_UI_DIR", ui);
        }
    }

    command.spawn().map(Some).map_err(|e| format!("failed to start the Chorux server: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ServerProcess(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            match spawn_server(&handle) {
                Ok(child) => {
                    *app.state::<ServerProcess>().0.lock().unwrap() = child;
                }
                Err(err) => eprintln!("{err}"),
            }

            let deadline = Instant::now() + Duration::from_secs(12);
            while !server_up() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(120));
            }

            if let Some(window) = app.get_webview_window("main") {
                // In release the window starts on the Tauri asset protocol; the
                // agent UI is served by the local sidecar so SSE and preview
                // proxying stay same-origin.
                let _ = window.eval(
                    "if (!location.href.startsWith('http://localhost:4317')) { location.href = 'http://localhost:4317'; }",
                );
                let _ = window.set_focus();
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Chorux");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = handle.state::<ServerProcess>().0.lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    });
}

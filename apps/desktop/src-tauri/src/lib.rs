use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent};

mod local_runtime;

struct ServerProcess {
    child: Mutex<Option<Child>>,
    exiting: Arc<AtomicBool>,
}

fn graceful_stop_child(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("/bin/kill").args(["-TERM", &pid]).status();
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[tauri::command]
async fn open_github_link(href: String) -> Result<(), String> {
    let url = tauri::Url::parse(&href).map_err(|e| e.to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("github.com" | "www.github.com" | "gist.github.com"))
    {
        return Err("Expected a GitHub URL".into());
    }

    open_web_url(url).await
}

#[tauri::command]
async fn open_public_link(href: String) -> Result<(), String> {
    let url = tauri::Url::parse(&href).map_err(|e| e.to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Expected an HTTP or HTTPS link without credentials".into());
    }
    open_web_url(url).await
}

#[tauri::command]
async fn focus_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

#[tauri::command]
async fn install_chrome_social_tab(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;

        let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
        let bundled = resources.join("ui").join("chrome-tab");
        let source = if bundled.join("manifest.json").is_file() {
            bundled
        } else {
            dev_root().ok_or("Chrome extension files are unavailable")?
                .join("apps/desktop/public/chrome-tab")
        };

        let folder = app.path().app_data_dir().map_err(|error| error.to_string())?.join("Chorux Social Tab");
        std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
        for entry in std::fs::read_dir(source).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if entry.file_type().map_err(|error| error.to_string())?.is_file() {
                std::fs::copy(entry.path(), folder.join(entry.file_name())).map_err(|error| error.to_string())?;
            }
        }

        let path = folder.to_string_lossy().into_owned();
        let mut clipboard = Command::new("/usr/bin/pbcopy").stdin(Stdio::piped()).spawn().map_err(|error| error.to_string())?;
        clipboard.stdin.take().ok_or("Clipboard unavailable")?.write_all(path.as_bytes()).map_err(|error| error.to_string())?;
        if !clipboard.wait().map_err(|error| error.to_string())?.success() {
            return Err("Could not copy the extension folder.".into());
        }
        let status = Command::new("/usr/bin/open").args(["-a", "Google Chrome", "chrome://extensions/"])
            .status().map_err(|error| error.to_string())?;
        if !status.success() {
            return Err("Google Chrome could not open. Install Chrome, then try again.".into());
        }
        Ok(path)
    }).await.map_err(|error| error.to_string())?;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("Download the extension to install it on this platform.".into())
    }
}

async fn open_web_url(url: tauri::Url) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let mut command = Command::new("/usr/bin/open");
        #[cfg(target_os = "windows")]
        let mut command = {
            let mut command = Command::new("rundll32.exe");
            command.arg("url.dll,FileProtocolHandler");
            command
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let mut command = Command::new("xdg-open");

        let status = command.arg(url.as_str()).status().map_err(|e| e.to_string())?;
        if status.success() { Ok(()) } else { Err(format!("Could not open link: {status}")) }
    })
    .await
    .map_err(|e| e.to_string())?
}

fn server_up() -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], 4317).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(180)).is_ok()
}

fn sidecar_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let sidecar = format!("chorux-server{}", std::env::consts::EXE_SUFFIX);
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [dir.join(&sidecar), dir.join("chorux-server-aarch64-apple-darwin"), dir.join("chorux-server-x86_64-apple-darwin")] {
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
    }
    if let Ok(resources) = app.path().resource_dir() {
        for name in [sidecar.as_str(), &format!("binaries/{sidecar}"), "binaries/chorux-server-aarch64-apple-darwin", "binaries/chorux-server-x86_64-apple-darwin"] {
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

    // A verified local server lives outside the app. Keep using the bundled
    // accessibility helper, which stays inside the signed macOS application.
    if local_ui.is_some() {
        if let Ok(exe) = std::env::current_exe() {
            let helper = exe.with_file_name("chorux-ax-helper");
            if helper.is_file() {
                command.env("CHORUX_AX_HELPER_BIN", helper);
            }
        }
    }
    let workspace = app.path().document_dir()
        .unwrap_or_else(|_| data_dir.clone())
        .join("Chorux");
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

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command.spawn().map(Some).map_err(|e| format!("failed to start the Chorux server: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let exiting = Arc::new(AtomicBool::new(false));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![open_github_link, open_public_link, focus_main_window, install_chrome_social_tab])
        .manage(ServerProcess {
            child: Mutex::new(None),
            exiting: Arc::clone(&exiting),
        })
        .setup(|app| {
            let handle = app.handle().clone();
            match spawn_server(&handle) {
                Ok(child) => {
                    *app.state::<ServerProcess>().child.lock().unwrap() = child;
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

            let watch_handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut consecutive_failures = 0u32;
                loop {
                    std::thread::sleep(Duration::from_millis(1500));
                    let state = watch_handle.state::<ServerProcess>();
                    if state.exiting.load(Ordering::SeqCst) {
                        break;
                    }
                    let died = {
                        let Ok(mut guard) = state.child.lock() else { continue };
                        match guard.as_mut() {
                            Some(child) => matches!(child.try_wait(), Ok(Some(_)) | Err(_)),
                            None => false,
                        }
                    };
                    if !died {
                        consecutive_failures = 0;
                        continue;
                    }
                    std::thread::sleep(Duration::from_millis(600));
                    if state.exiting.load(Ordering::SeqCst) || server_up() {
                        continue;
                    }
                    match spawn_server(&watch_handle) {
                        Ok(Some(new_child)) => {
                            if let Ok(mut guard) = state.child.lock() {
                                *guard = Some(new_child);
                            }
                            consecutive_failures = 0;
                            let wait_deadline = Instant::now() + Duration::from_secs(10);
                            while !server_up() && Instant::now() < wait_deadline && !state.exiting.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(120));
                            }
                        }
                        Ok(None) => {
                            consecutive_failures = 0;
                        }
                        Err(err) => {
                            consecutive_failures = consecutive_failures.saturating_add(1);
                            eprintln!("[chorux] sidecar watchdog respawn failed ({consecutive_failures}): {err}");
                            let backoff_ms = 2_000u64.saturating_mul(1 << consecutive_failures.min(4));
                            std::thread::sleep(Duration::from_millis(backoff_ms));
                        }
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Chorux");

    app.run(move |handle, event| {
        if let RunEvent::Exit = event {
            exiting.store(true, Ordering::SeqCst);
            let keep_alive = handle
                .path()
                .app_data_dir()
                .map(|dir| dir.join("keep-alive").exists())
                .unwrap_or(false);
            if !keep_alive {
                if let Ok(mut guard) = handle.state::<ServerProcess>().child.lock() {
                    if let Some(mut child) = guard.take() {
                        graceful_stop_child(&mut child);
                    }
                }
            }
        }
    });
}

use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;
use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

const DEFAULT_PORT: u64 = 8799;

fn skillar_home() -> Result<PathBuf, String> {
    if let Some(home) = std::env::var_os("SKILLAR_HOME") {
        return Ok(PathBuf::from(home));
    }
    std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join(".skillar"))
        .ok_or_else(|| "HOME is not set".to_string())
}

fn daemon_port(home: &std::path::Path) -> u64 {
    std::fs::read_to_string(home.join("config.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|config| config.get("port").and_then(Value::as_u64))
        .unwrap_or(DEFAULT_PORT)
}

/// The webview may only read the daemon's health probe and dashboard API; MCP, ingest and every
/// non-GET method stay out of reach so a compromised page cannot write through the shell.
fn allowed_daemon_path(path: &str) -> bool {
    let route = path.split('?').next().unwrap_or("");
    (route == "/healthz" || route.starts_with("/api/"))
        && !route.contains("..")
        && !route.contains('%')
        && !route.contains('\\')
}

#[tauri::command]
async fn daemon_get(path: String) -> Result<Value, String> {
    if !allowed_daemon_path(&path) {
        return Err(format!("path_not_allowed: {path}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let home = skillar_home()?;
        let token = std::fs::read_to_string(home.join("token"))
            .map_err(|e| format!("token_unreadable: {e}"))?;
        let url = format!("http://127.0.0.1:{}{}", daemon_port(&home), path);
        let response = ureq::get(&url)
            .timeout(Duration::from_secs(10))
            .set("Authorization", &format!("Bearer {}", token.trim()))
            .call()
            .map_err(|e| match e {
                ureq::Error::Status(code, _) => format!("daemon_status_{code}"),
                ureq::Error::Transport(_) => "daemon_unreachable".to_string(),
            })?;
        response
            .into_json::<Value>()
            .map_err(|e| format!("daemon_bad_json: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn sidecar_args(command: &str) -> Option<&'static [&'static str]> {
    match command {
        "doctor" => Some(&["doctor", "--json"]),
        "sync-status" => Some(&["sync", "status"]),
        "sync-reconnect" => Some(&["sync", "connect"]),
        "service-install" => Some(&["service", "install"]),
        _ => None,
    }
}

fn sidecar_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no executable directory")?;
    Ok(dir.join("skillar"))
}

#[tauri::command]
async fn skillar_cli(command: String) -> Result<Value, String> {
    let args = sidecar_args(&command).ok_or_else(|| format!("command_not_allowed: {command}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let output = Command::new(sidecar_path()?)
            .args(args)
            .output()
            .map_err(|e| format!("sidecar_failed: {e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        serde_json::from_str::<Value>(stdout.trim()).or_else(|_| {
            Ok(serde_json::json!({
                "exitCode": output.status.code(),
                "stdout": stdout,
                "stderr": String::from_utf8_lossy(&output.stderr),
            }))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn sidecar_info() -> Result<Value, String> {
    let path = sidecar_path()?;
    Ok(serde_json::json!({ "path": path, "present": path.exists() }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            app.deep_link().register_all()?;
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls: Vec<String> = event.urls().iter().map(|u| u.to_string()).collect();
                let _ = handle.emit("deep-link", urls);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon_get,
            skillar_cli,
            sidecar_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running skillar desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_paths_are_read_only_dashboard_routes() {
        assert!(allowed_daemon_path("/healthz"));
        assert!(allowed_daemon_path("/api/skills"));
        assert!(allowed_daemon_path("/api/skills/usage?from=1"));
        assert!(!allowed_daemon_path("/mcp"));
        assert!(!allowed_daemon_path("/ingest/hook/omo"));
        assert!(!allowed_daemon_path("/api/../mcp"));
        assert!(!allowed_daemon_path("/%61pi/skills"));
        assert!(!allowed_daemon_path("/api%2F..%2Fmcp"));
        assert!(!allowed_daemon_path("http://evil/api/x"));
    }

    #[test]
    fn sidecar_commands_are_allowlisted() {
        assert_eq!(sidecar_args("doctor"), Some(&["doctor", "--json"][..]));
        assert!(sidecar_args("serve").is_none());
        assert!(sidecar_args("doctor --json; rm").is_none());
    }

    #[test]
    fn port_falls_back_to_default() {
        let dir = std::env::temp_dir().join(format!("skillar-desktop-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(daemon_port(&dir), DEFAULT_PORT);
        std::fs::write(dir.join("config.json"), r#"{"port":9900}"#).unwrap();
        assert_eq!(daemon_port(&dir), 9900);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

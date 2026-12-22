use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::Manager;
use tokio::process::{Child, ChildStdout, Command};

use crate::backend_lifecycle::BackendProcessState;
use crate::control_server::random_token;
use crate::data_dir;

#[cfg(all(target_os = "windows", not(debug_assertions)))]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackendEndpoint {
    pub(crate) mode: &'static str,
    pub(crate) transport: &'static str,
    pub(crate) url: String,
    pub(crate) token: String,
    pub(crate) protocol_version: u32,
    #[serde(skip_serializing)]
    pub(crate) service_connections: HashMap<String, serde_json::Value>,
}

#[derive(Default)]
pub(crate) struct BackendState {
    process: BackendProcessState<BackendEndpoint>,
}

impl BackendState {
    pub(crate) async fn stop(&self) {
        self.process.stop().await;
    }

    pub(crate) fn stop_sync(&self) {
        self.process.stop_sync();
    }

    pub(crate) fn runtime_error(&self) -> Option<String> {
        self.process.runtime_error()
    }

    pub(crate) fn clear_runtime_state(&self) {
        self.process.clear_runtime_state();
    }

    pub(crate) fn set_runtime_error(&self, value: String) {
        self.process.set_runtime_error(value);
    }

    pub(crate) async fn endpoint(&self) -> Result<BackendEndpoint, String> {
        self.process.endpoint("AI Once 后台未就绪").await
    }

    pub(crate) fn service_connection(
        &self,
        protocol: &str,
        version: &str,
    ) -> Option<serde_json::Value> {
        let key = format!("{protocol}@{version}");
        self.process
            .current_endpoint()
            .and_then(|endpoint| endpoint.service_connections.get(&key).cloned())
    }
}

pub(crate) async fn start_backend(
    app: tauri::AppHandle,
    state: Arc<BackendState>,
) -> Result<(), String> {
    let session_token = random_token("ai-once-backend");
    let spawn_token = session_token.clone();
    state
        .process
        .start(
            move || spawn_backend_child(&app, &spawn_token),
            move |value| backend_endpoint_from_ready(value, &session_token),
        )
        .await
}

fn spawn_backend_child(
    app: &tauri::AppHandle,
    session_token: &str,
) -> Result<(Child, ChildStdout), String> {
    let data_dir = data_dir::resolve_data_dir(app)?;
    data_dir::ensure_writable_dir(&data_dir)?;

    let mut cmd = Command::new(resolve_backend_sidecar(app)?);
    cmd.env_remove(crate::launch_config::WEBVIEW2_USER_DATA_FOLDER_ENV);
    cmd.env("FW_APP_SESSION_TOKEN", session_token);
    cmd.env("FW_APP_DATA_DIR", &data_dir);
    if let Some(port) = crate::launch_config::current().backend_port() {
        cmd.arg("-port").arg(port.to_string());
    }
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::inherit());
    cmd.kill_on_drop(true);
    hide_backend_console(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 AI Once 后台失败: {e}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "AI Once 后台 stdout 不可用".to_string())?;
    Ok((child, stdout))
}

fn backend_endpoint_from_ready(
    value: serde_json::Value,
    session_token: &str,
) -> Option<BackendEndpoint> {
    if value.get("type").and_then(|v| v.as_str()) != Some("ready") {
        return None;
    }
    let ipc = value.get("ipc")?;
    let url = ipc
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|url| url.starts_with("ws://127.0.0.1:"))?
        .to_string();
    let mut service_connections = HashMap::new();
    if let Some(services) = value.get("services").and_then(|v| v.as_object()) {
        for (key, conn) in services {
            if conn.is_object() {
                service_connections.insert(key.clone(), conn.clone());
            }
        }
    }
    Some(BackendEndpoint {
        mode: "direct",
        transport: "local-websocket",
        url,
        token: session_token.to_string(),
        protocol_version: 1,
        service_connections,
    })
}

fn hide_backend_console(cmd: &mut Command) {
    #[cfg(all(target_os = "windows", not(debug_assertions)))]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(not(all(target_os = "windows", not(debug_assertions))))]
    {
        let _ = cmd;
    }
}

fn resolve_backend_sidecar(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let exe_name = if cfg!(target_os = "windows") {
        "ai-once-backend.exe"
    } else {
        "ai-once-backend"
    };
    let candidates = [
        std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(|dir| dir.join(exe_name))),
        app.path().resource_dir().ok().map(|dir| dir.join(exe_name)),
    ];

    for candidate in candidates.into_iter().flatten() {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err(format!("AI Once 后台 sidecar 不存在: {exe_name}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ready_payload_with_isolated_service_connection() {
        let ready = serde_json::json!({
            "type": "ready",
            "ipc": {
                "url": "ws://127.0.0.1:41001"
            },
            "services": {
                "text-selection.actions@1.0.0": {
                    "transport": "http",
                    "baseUrl": "http://127.0.0.1:41002/fw-services/text-selection.actions/1.0.0",
                    "auth": {
                        "type": "bearer",
                        "token": "service-secret"
                    }
                }
            }
        });

        let endpoint = backend_endpoint_from_ready(ready, "ws-session-secret")
            .expect("ready payload with service connection should parse");
        assert_eq!(endpoint.url, "ws://127.0.0.1:41001");
        assert_eq!(endpoint.token, "ws-session-secret");

        let conn = endpoint
            .service_connections
            .get("text-selection.actions@1.0.0")
            .expect("service connection must be captured");
        assert_eq!(conn["transport"], "http");
        assert_eq!(conn["auth"]["token"], "service-secret");

        let serialized_for_webview =
            serde_json::to_value(&endpoint).expect("endpoint serializes cleanly");
        assert!(
            serialized_for_webview.get("serviceConnections").is_none(),
            "前端 WebView IPC 不得暴露内部业务服务连接与令牌"
        );
    }

    #[test]
    fn ignores_non_object_or_missing_services_gracefully() {
        let ready = serde_json::json!({
            "type": "ready",
            "ipc": { "url": "ws://127.0.0.1:41003" },
            "services": {
                "bad": "not-an-object"
            }
        });
        let endpoint = backend_endpoint_from_ready(ready, "ws-secret")
            .expect("ready payload without valid services should still parse");
        assert!(endpoint.service_connections.is_empty());
    }
}

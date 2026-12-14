use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::Manager;

use crate::backend_sidecar::BackendState;
use crate::fw_window::{apply_control_action, FwWindowState};

pub(crate) const AI_ONCE_APP_ID: &str = "ai-once";
const FW_CONTROL_SERVER_ID: &str = "fw-control";
const TEXT_SELECTION_PROTOCOL: &str = "text-selection.actions";
const TEXT_SELECTION_VERSION: &str = "1.0.0";

/// 每条接入连接独立线程名，避免单个控制连接异常拖慢后续控制指令。
const CONTROL_CONNECTION_THREAD_NAME: &str = "ai-once-control-conn";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCommandDescriptor {
    pub(crate) id: &'static str,
    pub(crate) title: &'static str,
}

#[derive(Clone, Serialize)]
pub(crate) struct ControlEndpoint {
    pub(crate) url: String,
    pub(crate) token: String,
}

pub(crate) struct ControlServerConfig {
    pub(crate) name: &'static str,
    pub(crate) app_id: &'static str,
    pub(crate) server_id: &'static str,
    pub(crate) bind_addr: &'static str,
    pub(crate) token: String,
    pub(crate) announce_to_stdout: bool,
}

#[derive(Debug)]
struct ControlRequest {
    method: String,
    path: String,
    token: String,
    body: Vec<u8>,
}

pub(crate) fn available_commands() -> Vec<AppCommandDescriptor> {
    vec![
        AppCommandDescriptor {
            id: "open-settings",
            title: "打开 AI Once 设置",
        },
        AppCommandDescriptor {
            id: "new-prompt",
            title: "新建一次性 Prompt",
        },
    ]
}

pub(crate) fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("failed to generate ai-once token");
    format!("{prefix}-{}", hex_token(&bytes))
}

fn hex_token(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn start_control_server(
    app: tauri::AppHandle,
    window_state: Arc<FwWindowState>,
    config: ControlServerConfig,
) -> Result<ControlEndpoint, String> {
    let listener =
        TcpListener::bind(config.bind_addr).map_err(|e| format!("启动{}失败: {e}", config.name))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取{}端口失败: {e}", config.name))?
        .port();

    let endpoint = ControlEndpoint {
        url: format!("http://127.0.0.1:{port}"),
        token: config.token,
    };

    if config.announce_to_stdout {
        write_stdout_json_line(serde_json::json!({
            "type": "fw-app-control-ready",
            "control": {
                "mode": "http",
                "url": endpoint.url,
                "token": endpoint.token,
                "appId": config.app_id,
                "serverId": config.server_id,
                "protocolVersion": 1
            }
        }));
    }

    let expected_token = endpoint.token.clone();
    let server_name = config.name;
    let app_id = config.app_id;
    let server_id = config.server_id;
    thread::Builder::new()
        .name(server_name.to_string())
        .spawn(move || {
            serve_control_listener(listener, server_name, move |stream| {
                handle_control_connection(
                    stream,
                    &app,
                    &window_state,
                    &expected_token,
                    app_id,
                    server_id,
                );
            });
        })
        .map_err(|e| format!("启动{}线程失败: {e}", config.name))?;

    Ok(endpoint)
}

fn serve_control_listener<F>(listener: TcpListener, server_name: &'static str, on_connection: F)
where
    F: Fn(TcpStream) + Clone + Send + 'static,
{
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let on_connection = on_connection.clone();
                let spawned = thread::Builder::new()
                    .name(CONTROL_CONNECTION_THREAD_NAME.to_string())
                    .spawn(move || on_connection(stream));
                if let Err(error) = spawned {
                    eprintln!("[ai-once] {server_name} 连接处理线程启动失败: {error}");
                }
            }
            Err(error) => {
                eprintln!("[ai-once] {server_name} connection failed: {error}");
                break;
            }
        }
    }
}

fn handle_control_connection(
    mut stream: TcpStream,
    app: &tauri::AppHandle,
    window_state: &FwWindowState,
    expected_token: &str,
    app_id: &str,
    server_id: &str,
) {
    let request = match read_control_request(&mut stream) {
        Ok(request) => request,
        Err(error) => {
            write_control_response(
                &mut stream,
                400,
                serde_json::json!({ "ok": false, "error": error }),
            );
            return;
        }
    };

    if request.path != "/control" {
        write_control_response(
            &mut stream,
            404,
            serde_json::json!({ "ok": false, "error": "控制入口不存在" }),
        );
        return;
    }
    if request.method != "POST" {
        write_control_response(
            &mut stream,
            405,
            serde_json::json!({ "ok": false, "error": "控制入口只接受 POST" }),
        );
        return;
    }
    if request.token != expected_token {
        write_control_response(
            &mut stream,
            401,
            serde_json::json!({ "ok": false, "error": "控制令牌无效" }),
        );
        return;
    }

    let value = serde_json::from_slice::<serde_json::Value>(&request.body)
        .unwrap_or_else(|_| serde_json::json!({}));
    let action = value
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("show");
    let command = value.get("command").and_then(|v| v.as_str());

    if action == "describeHostShortcuts" {
        write_control_response(
            &mut stream,
            200,
            serde_json::json!({
                "ok": true,
                "appId": app_id,
                "serverId": server_id,
                "protocolVersion": 1,
                "hostShortcuts": available_commands()
            }),
        );
        return;
    }

    if action == "getServiceConnection" {
        let backend_state = app.state::<Arc<BackendState>>().inner();
        let (status, body) =
            resolve_service_connection_reply(server_id, &value, |protocol, version| {
                backend_state.service_connection(protocol, version)
            });
        write_control_response(&mut stream, status, body);
        return;
    }

    match apply_control_action(app, window_state, action, command) {
        Ok(()) => write_control_response(
            &mut stream,
            200,
            serde_json::json!({
                "ok": true,
                "appId": app_id,
                "serverId": server_id,
                "protocolVersion": 1
            }),
        ),
        Err(error) => write_control_response(
            &mut stream,
            400,
            serde_json::json!({ "ok": false, "error": error }),
        ),
    }
}

fn resolve_service_connection_reply(
    server_id: &str,
    payload: &serde_json::Value,
    lookup: impl FnOnce(&str, &str) -> Option<serde_json::Value>,
) -> (u16, serde_json::Value) {
    if server_id != FW_CONTROL_SERVER_ID {
        return (
            403,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_SERVICE_UNAVAILABLE",
                    "message": "仅宿主控制通道允许获取业务服务连接信息"
                }
            }),
        );
    }

    let protocol = payload
        .get("protocol")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let version = payload
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let (Some(protocol), Some(version)) = (protocol, version) else {
        return (
            502,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_CONNECTION_INFO_FAILED",
                    "message": "getServiceConnection 缺少有效的 protocol 或 version 字段"
                }
            }),
        );
    };

    if protocol != TEXT_SELECTION_PROTOCOL || version != TEXT_SELECTION_VERSION {
        return (
            503,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_SERVICE_UNAVAILABLE",
                    "message": format!("AI Once 未提供服务 {protocol}@{version}")
                }
            }),
        );
    }

    match lookup(protocol, version) {
        Some(connection) if connection.is_object() => {
            (200, serde_json::json!({ "connection": connection }))
        }
        _ => (
            503,
            serde_json::json!({
                "error": {
                    "code": "FW_APP_SERVICE_NOT_READY",
                    "message": "AI Once 后台服务尚未就绪"
                }
            }),
        ),
    }
}

fn read_control_request(stream: &mut TcpStream) -> Result<ControlRequest, String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));

    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("读取控制请求失败: {e}"))?;
        if n == 0 {
            return Err("控制请求为空".to_string());
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(end) = find_header_end(&buffer) {
            break end;
        }
        if buffer.len() > 64 * 1024 {
            return Err("控制请求头过大".to_string());
        }
    };

    let header = String::from_utf8_lossy(&buffer[..header_end]);
    let mut lines = header.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or_default().to_string();
    let path = request_parts.next().unwrap_or_default().to_string();

    let mut content_length = 0usize;
    let mut token = String::new();
    for line in lines {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if key.eq_ignore_ascii_case("content-length") {
            content_length = value.parse::<usize>().unwrap_or(0);
        }
        if key.eq_ignore_ascii_case("x-fw-control-token") {
            token = value.to_string();
        }
    }

    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("读取控制请求体失败: {e}"))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Ok(ControlRequest {
        method,
        path,
        token,
        body,
    })
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
}

fn write_control_response(stream: &mut TcpStream, status: u16, body: serde_json::Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let payload = body.to_string();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len(),
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(payload.as_bytes());
    let _ = stream.flush();
}

fn write_stdout_json_line(value: serde_json::Value) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{}", value);
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use super::*;

    #[derive(Default)]
    struct TestSignal {
        ready: Mutex<bool>,
        condvar: Condvar,
    }

    impl TestSignal {
        fn notify(&self) {
            if let Ok(mut ready) = self.ready.lock() {
                *ready = true;
                self.condvar.notify_all();
            }
        }

        fn wait_timeout(&self, timeout: Duration) -> bool {
            let Ok(guard) = self.ready.lock() else {
                return false;
            };
            self.condvar
                .wait_timeout_while(guard, timeout, |ready| !*ready)
                .map(|(guard, _)| *guard)
                .unwrap_or(false)
        }
    }

    #[test]
    fn available_commands_contains_only_host_shortcuts() {
        let ids: Vec<&str> = available_commands().into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["open-settings", "new-prompt"]);
    }

    #[test]
    fn get_service_connection_returns_connection_when_ready() {
        let expected = serde_json::json!({
            "transport": "http",
            "baseUrl": "http://127.0.0.1:41234/fw-services/text-selection.actions/1.0.0",
            "auth": { "type": "bearer", "token": "svc-token" }
        });
        let (status, body) = resolve_service_connection_reply(
            FW_CONTROL_SERVER_ID,
            &serde_json::json!({
                "action": "getServiceConnection",
                "protocol": "text-selection.actions",
                "version": "1.0.0"
            }),
            |protocol, version| {
                assert_eq!(protocol, "text-selection.actions");
                assert_eq!(version, "1.0.0");
                Some(expected.clone())
            },
        );
        assert_eq!(status, 200);
        assert_eq!(body["connection"], expected);
        assert!(body.get("error").is_none());
    }

    #[test]
    fn get_service_connection_returns_fw_app_not_ready_when_backend_starting() {
        let (status, body) = resolve_service_connection_reply(
            FW_CONTROL_SERVER_ID,
            &serde_json::json!({
                "action": "getServiceConnection",
                "protocol": "text-selection.actions",
                "version": "1.0.0"
            }),
            |_, _| None,
        );
        assert_eq!(status, 503);
        assert_eq!(body["error"]["code"], "FW_APP_SERVICE_NOT_READY");
        assert!(body.get("connection").is_none());
    }

    #[test]
    fn get_service_connection_rejects_unsupported_protocol_or_version() {
        for (protocol, version) in [
            ("text-selection.actions", "2.0.0"),
            ("filesystem.search", "1.0.0"),
        ] {
            let (status, body) = resolve_service_connection_reply(
                FW_CONTROL_SERVER_ID,
                &serde_json::json!({
                    "action": "getServiceConnection",
                    "protocol": protocol,
                    "version": version
                }),
                |_, _| unreachable!("不支持的协议或版本不应触发后台查询"),
            );
            assert_eq!(status, 503);
            assert_eq!(body["error"]["code"], "FW_APP_SERVICE_UNAVAILABLE");
        }
    }

    #[test]
    fn get_service_connection_rejects_single_instance_server() {
        let (status, body) = resolve_service_connection_reply(
            "single-instance",
            &serde_json::json!({
                "action": "getServiceConnection",
                "protocol": "text-selection.actions",
                "version": "1.0.0"
            }),
            |_, _| unreachable!("单实例控制服不得提供业务连接"),
        );
        assert_eq!(status, 403);
        assert_eq!(body["error"]["code"], "FW_APP_SERVICE_UNAVAILABLE");
    }

    #[test]
    fn get_service_connection_rejects_missing_protocol_fields() {
        let (status, body) = resolve_service_connection_reply(
            FW_CONTROL_SERVER_ID,
            &serde_json::json!({ "action": "getServiceConnection" }),
            |_, _| unreachable!("缺少字段不应触发后台查询"),
        );
        assert_eq!(status, 502);
        assert_eq!(body["error"]["code"], "FW_APP_CONNECTION_INFO_FAILED");
    }

    #[test]
    fn slow_request_does_not_block_other_connections() {
        let slow_entered = Arc::new(TestSignal::default());
        let release_slow = Arc::new(TestSignal::default());
        let slow_entered_for_server = slow_entered.clone();
        let release_slow_for_server = release_slow.clone();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind control listener");
        let addr = listener
            .local_addr()
            .expect("control listener addr")
            .to_string();
        thread::spawn(move || {
            serve_control_listener(listener, "test-control-listener", move |mut stream| {
                let request = read_control_request(&mut stream).expect("read request");
                if request.body == b"slow-action" {
                    slow_entered_for_server.notify();
                    let _ = release_slow_for_server.wait_timeout(Duration::from_secs(2));
                }
                let payload = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
                let _ = stream.write_all(payload.as_bytes());
                let _ = stream.flush();
            });
        });

        let slow_addr = addr.clone();
        let slow = thread::spawn(move || {
            let mut stream = TcpStream::connect(&slow_addr).expect("connect slow request");
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .expect("set slow read timeout");
            stream
                .write_all(b"POST /control HTTP/1.1\r\nContent-Length: 11\r\n\r\nslow-action")
                .expect("write slow request");
            let mut response = Vec::new();
            let _ = stream.read_to_end(&mut response);
            response
        });
        assert!(
            slow_entered.wait_timeout(Duration::from_secs(2)),
            "slow request should reach handler before sending fast request"
        );

        let started = Instant::now();
        let mut fast = TcpStream::connect(&addr).expect("connect fast request");
        fast.set_read_timeout(Some(Duration::from_secs(2)))
            .expect("set fast read timeout");
        fast.write_all(b"POST /control HTTP/1.1\r\nContent-Length: 11\r\n\r\nfast-action")
            .expect("write fast request");
        let mut response = Vec::new();
        fast.read_to_end(&mut response).expect("read fast response");
        let elapsed = started.elapsed();

        release_slow.notify();

        assert!(
            elapsed < Duration::from_millis(300),
            "fast request was blocked by slow request: {elapsed:?}"
        );
        assert!(String::from_utf8_lossy(&response).starts_with("HTTP/1.1 200"));

        let slow_response = slow.join().expect("slow request thread");
        assert!(String::from_utf8_lossy(&slow_response).starts_with("HTTP/1.1 200"));
    }
}

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde::Serialize;

use crate::backend_control_client::{
    handle_capability_action, is_capability_action, CapabilityForwardOptions,
};
use crate::control_http_client::{CancelProbe, ControlRequestError};
use crate::fw_window::{apply_control_action, FwWindowState};

pub(crate) const AI_ONCE_APP_ID: &str = "ai-once";

/// 每条接入连接独立线程名，避免长耗时能力调用阻塞其他控制动作。
const CONTROL_CONNECTION_THREAD_NAME: &str = "ai-once-control-conn";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCommandDescriptor {
    pub(crate) id: &'static str,
    pub(crate) title: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) config_fields: Option<&'static [AppCommandConfigField]>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCommandConfigField {
    pub(crate) id: &'static str,
    pub(crate) label: &'static str,
    pub(crate) option_source: &'static str,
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
    timeout_ms: Option<u64>,
    body: Vec<u8>,
}

pub(crate) fn available_commands() -> Vec<AppCommandDescriptor> {
    vec![
        AppCommandDescriptor {
            id: "open-settings",
            title: "打开 AI Once 设置",
            kind: Some("hostShortcut"),
            description: None,
            config_fields: None,
        },
        AppCommandDescriptor {
            id: "ask-once",
            title: "一次性 AI 提问",
            kind: Some("capability"),
            description: Some("接受一段文字并返回 AI 回复。"),
            config_fields: Some(&[
                AppCommandConfigField {
                    id: "spaceId",
                    label: "工作空间",
                    option_source: "list-spaces",
                },
                AppCommandConfigField {
                    id: "templateId",
                    label: "提示词模板",
                    option_source: "list-templates",
                },
            ]),
        },
        AppCommandDescriptor {
            id: "new-prompt",
            title: "新建一次性 Prompt",
            kind: Some("hostShortcut"),
            description: None,
            config_fields: None,
        },
    ]
}

fn available_host_shortcuts() -> Vec<AppCommandDescriptor> {
    available_commands()
        .into_iter()
        .filter(|command| command.kind == Some("hostShortcut"))
        .collect()
}

fn available_capabilities() -> Vec<AppCommandDescriptor> {
    available_commands()
        .into_iter()
        .filter(|command| command.kind == Some("capability"))
        .collect()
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
    window_state: std::sync::Arc<FwWindowState>,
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

/// 接入循环：每条连接派生独立线程，任何耗时的能力调用都不会阻塞后续控制请求。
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

    if action == "describeCapabilities" {
        write_control_response(
            &mut stream,
            200,
            serde_json::json!({
                "ok": true,
                "appId": app_id,
                "serverId": server_id,
                "protocolVersion": 1,
                "capabilities": available_capabilities()
            }),
        );
        return;
    }

    if action == "describeHostShortcuts" {
        write_control_response(
            &mut stream,
            200,
            serde_json::json!({
                "ok": true,
                "appId": app_id,
                "serverId": server_id,
                "protocolVersion": 1,
                "hostShortcuts": available_host_shortcuts()
            }),
        );
        return;
    }

    if is_capability_action(action) {
        let is_cancelled = match upstream_closed_probe(&stream) {
            Ok(probe) => Some(probe),
            Err(error) => {
                write_control_response(
                    &mut stream,
                    500,
                    serde_json::json!({ "ok": false, "error": error }),
                );
                return;
            }
        };
        let forward = CapabilityForwardOptions {
            timeout_ms: request.timeout_ms,
            is_cancelled,
        };
        let result = handle_capability_action(app, action, &value, &forward);
        // 探测用的克隆句柄共享底层 socket，写回响应前恢复阻塞模式。
        let _ = stream.set_nonblocking(false);
        match result {
            Ok(response) => write_control_response(&mut stream, 200, response),
            Err(ControlRequestError::Cancelled) => {}
            Err(ControlRequestError::Timeout(error)) => write_control_response(
                &mut stream,
                504,
                serde_json::json!({ "ok": false, "error": error }),
            ),
            Err(ControlRequestError::Failed(error)) => write_control_response(
                &mut stream,
                400,
                serde_json::json!({ "ok": false, "error": error }),
            ),
        }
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

/// 构造上游断连探测器：克隆上游 socket 并置为非阻塞，`peek` 读到 EOF 即判定断开。
fn upstream_closed_probe(stream: &TcpStream) -> Result<CancelProbe, String> {
    let probe_stream = stream
        .try_clone()
        .map_err(|e| format!("复制上游连接失败: {e}"))?;
    probe_stream
        .set_nonblocking(true)
        .map_err(|e| format!("设置上游断连探测失败: {e}"))?;
    Ok(Arc::new(move || {
        let mut buffer = [0u8; 1];
        match probe_stream.peek(&mut buffer) {
            Ok(0) => true,
            Ok(_) => false,
            Err(error) if error.kind() == ErrorKind::WouldBlock => false,
            Err(_) => true,
        }
    }))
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
    let mut timeout_ms = None;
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
        if key.eq_ignore_ascii_case("x-fw-timeout-ms") {
            timeout_ms = Some(parse_forward_timeout_ms(value)?);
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
        timeout_ms,
        body,
    })
}

fn parse_forward_timeout_ms(value: &str) -> Result<u64, String> {
    match value.parse::<u64>() {
        Ok(ms) if ms > 0 => Ok(ms),
        _ => Err("X-FW-Timeout-Ms 必须是正整数毫秒".to_string()),
    }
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
        404 => "Not Found",
        405 => "Method Not Allowed",
        504 => "Gateway Timeout",
        _ => "Internal Server Error",
    };
    let payload = body.to_string();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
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
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use crate::control_http_client::test_support::{read_http_request, spawn_mock_listener};
    use crate::control_http_client::{
        post_json_control_request_with_options, ControlRequestError, ControlRequestOptions,
        HttpControlEndpoint,
    };

    use super::{
        parse_forward_timeout_ms, read_control_request, serve_control_listener,
        upstream_closed_probe, ControlRequest,
    };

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

    fn parse_request(raw: &[u8]) -> Result<ControlRequest, String> {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind request listener");
        let addr = listener.local_addr().expect("request listener addr");
        let mut client = TcpStream::connect(addr).expect("connect request listener");
        client.write_all(raw).expect("write raw request");
        let (mut server, _) = listener.accept().expect("accept raw request");
        read_control_request(&mut server)
    }

    #[test]
    fn parses_forward_timeout_header_case_insensitively() {
        let request = parse_request(
            b"POST /control HTTP/1.1\r\nHost: test\r\nx-fw-timeout-ms: 2500\r\nContent-Length: 0\r\n\r\n",
        )
        .expect("valid timeout header should parse");
        assert_eq!(request.timeout_ms, Some(2500));
    }

    #[test]
    fn rejects_non_positive_or_invalid_forward_timeout_header() {
        for raw in [
            &b"POST /control HTTP/1.1\r\nX-FW-Timeout-Ms: 0\r\nContent-Length: 0\r\n\r\n"[..],
            &b"POST /control HTTP/1.1\r\nX-FW-Timeout-Ms: abc\r\nContent-Length: 0\r\n\r\n"[..],
            &b"POST /control HTTP/1.1\r\nX-FW-Timeout-Ms: -5\r\nContent-Length: 0\r\n\r\n"[..],
        ] {
            let error = parse_request(raw).expect_err("invalid timeout header should be rejected");
            assert_eq!(error, "X-FW-Timeout-Ms 必须是正整数毫秒");
        }
    }

    #[test]
    fn omits_forward_timeout_when_header_is_absent() {
        let request = parse_request(b"POST /control HTTP/1.1\r\nContent-Length: 0\r\n\r\n")
            .expect("request without timeout header should parse");
        assert_eq!(request.timeout_ms, None);
    }

    #[test]
    fn rejects_zero_directly_in_parser() {
        assert_eq!(
            parse_forward_timeout_ms("0").expect_err("zero must be rejected"),
            "X-FW-Timeout-Ms 必须是正整数毫秒"
        );
        assert_eq!(
            parse_forward_timeout_ms("120").expect("positive value"),
            120
        );
    }

    #[test]
    fn upstream_disconnect_cancels_backend_connection() {
        let (backend_ready_tx, backend_ready_rx) = mpsc::channel();
        let (backend_addr, backend) = spawn_mock_listener(move |mut stream| {
            let _ = read_http_request(&mut stream);
            let _ = backend_ready_tx.send(());
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .expect("set backend read timeout");
            let mut probe = [0u8; 1];
            matches!(stream.read(&mut probe), Ok(0))
        });

        let upstream_listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream listener");
        let upstream_addr = upstream_listener
            .local_addr()
            .expect("upstream listener addr");
        let upstream_client = TcpStream::connect(upstream_addr).expect("connect upstream");
        let (upstream_server, _) = upstream_listener.accept().expect("accept upstream");
        let is_cancelled = upstream_closed_probe(&upstream_server).expect("build cancel probe");

        let forward = thread::spawn(move || {
            post_json_control_request_with_options(
                &HttpControlEndpoint::new(&backend_addr, "test-token"),
                "/control",
                serde_json::json!({ "action": "invokeCapability" }),
                &ControlRequestOptions {
                    is_cancelled: Some(is_cancelled),
                    ..Default::default()
                },
                "测试后台能力请求失败",
            )
        });

        backend_ready_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("backend should receive forwarded request before upstream disconnects");
        let cancel_started = Instant::now();
        drop(upstream_client);

        let result = forward.join().expect("forward thread");
        assert!(
            matches!(result, Err(ControlRequestError::Cancelled)),
            "expected cancellation failure, got: {:?}",
            result.map(|value| value.to_string())
        );
        assert!(
            cancel_started.elapsed() < Duration::from_millis(800),
            "cancellation took too long: {:?}",
            cancel_started.elapsed()
        );
        assert!(
            backend.join().expect("mock backend thread"),
            "mock backend should observe EOF after upstream disconnect"
        );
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
                let request = read_http_request(&mut stream);
                if request.contains("slow-action") {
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

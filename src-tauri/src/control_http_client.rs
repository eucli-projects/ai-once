use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const CANCELLATION_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// 上游断连探测器：返回 `true` 表示上游（宿主）已关闭连接。
pub(crate) type CancelProbe = Arc<dyn Fn() -> bool + Send + Sync>;

pub(crate) struct HttpControlEndpoint {
    addr: String,
    token: String,
}

impl HttpControlEndpoint {
    pub(crate) fn new(addr: impl Into<String>, token: impl Into<String>) -> Self {
        Self {
            addr: addr.into(),
            token: token.into(),
        }
    }
}

/// 控制面转发执行策略。
///
/// - `read_timeout = None` 表示转发层不设硬编码读取上限，由下游后台作唯一权威判决；
/// - `forward_timeout_ms` 会以 `X-FW-Timeout-Ms` 请求头透传给下游后台；
/// - `is_cancelled` 每 `100ms` 轮询一次，一旦上游断开立即关闭下游连接。
#[derive(Default)]
pub(crate) struct ControlRequestOptions {
    pub(crate) read_timeout: Option<Duration>,
    pub(crate) forward_timeout_ms: Option<u64>,
    pub(crate) is_cancelled: Option<CancelProbe>,
}

/// 控制请求失败的语义分类：区分上游取消、转发层超时与普通失败。
#[derive(Debug)]
pub(crate) enum ControlRequestError {
    Cancelled,
    Timeout(String),
    Failed(String),
}

impl ControlRequestError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Cancelled => "控制请求已取消".to_string(),
            Self::Timeout(message) | Self::Failed(message) => message,
        }
    }
}

pub(crate) fn post_json_control_request(
    endpoint: &HttpControlEndpoint,
    path: &str,
    body: serde_json::Value,
    timeout: Duration,
    error_context: &str,
) -> Result<serde_json::Value, String> {
    let options = ControlRequestOptions {
        read_timeout: Some(timeout),
        ..Default::default()
    };
    post_json_control_request_with_options(endpoint, path, body, &options, error_context)
        .map_err(ControlRequestError::into_message)
}

pub(crate) fn post_json_control_request_with_options(
    endpoint: &HttpControlEndpoint,
    path: &str,
    body: serde_json::Value,
    options: &ControlRequestOptions,
    error_context: &str,
) -> Result<serde_json::Value, ControlRequestError> {
    let body = body.to_string();
    let forward_timeout_header = options
        .forward_timeout_ms
        .map(|ms| format!("X-FW-Timeout-Ms: {ms}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-FW-Control-Token: {}\r\n{forward_timeout_header}Connection: close\r\n\r\n{}",
        endpoint.addr,
        body.len(),
        endpoint.token,
        body,
    );

    let mut stream = connect_control_stream(&endpoint.addr, error_context)?;
    stream.set_write_timeout(Some(WRITE_TIMEOUT)).map_err(|e| {
        ControlRequestError::Failed(format!("{error_context}: 设置写入超时失败: {e}"))
    })?;
    stream
        .write_all(request.as_bytes())
        .map_err(|e| ControlRequestError::Failed(format!("{error_context}: 发送失败: {e}")))?;

    let response = read_control_response(&mut stream, options, error_context)?;
    parse_control_response(&response, error_context)
}

fn connect_control_stream(
    addr: &str,
    error_context: &str,
) -> Result<TcpStream, ControlRequestError> {
    let addresses = addr.to_socket_addrs().map_err(|e| {
        ControlRequestError::Failed(format!("{error_context}: 解析后台地址失败: {e}"))
    })?;
    let mut last_error = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = Some(error),
        }
    }
    Err(ControlRequestError::Failed(match last_error {
        Some(error) => format!("{error_context}: 连接失败: {error}"),
        None => format!("{error_context}: 连接失败: 未解析到可用地址"),
    }))
}

fn read_control_response(
    stream: &mut TcpStream,
    options: &ControlRequestOptions,
    error_context: &str,
) -> Result<Vec<u8>, ControlRequestError> {
    let deadline = options.read_timeout.map(|timeout| Instant::now() + timeout);
    let mut response = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if options.is_cancelled.as_ref().is_some_and(|probe| probe()) {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(ControlRequestError::Cancelled);
        }

        let remaining = deadline.map(|deadline| deadline.saturating_duration_since(Instant::now()));
        if remaining == Some(Duration::ZERO) {
            let _ = stream.shutdown(Shutdown::Both);
            let millis = options.read_timeout.unwrap_or_default().as_millis();
            return Err(ControlRequestError::Timeout(format!(
                "{error_context}: 转发层等待后台响应超时（读取截止时间 {millis}ms）"
            )));
        }

        // 平台不接受 0 值 read timeout（Windows 上会退化为无限等待），至少保留 1ms。
        let poll_interval = remaining
            .map(|remaining| remaining.min(CANCELLATION_POLL_INTERVAL))
            .unwrap_or(CANCELLATION_POLL_INTERVAL)
            .max(Duration::from_millis(1));
        stream.set_read_timeout(Some(poll_interval)).map_err(|e| {
            ControlRequestError::Failed(format!("{error_context}: 设置读取超时失败: {e}"))
        })?;
        match stream.read(&mut chunk) {
            Ok(0) => return Ok(response),
            Ok(n) => response.extend_from_slice(&chunk[..n]),
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                continue
            }
            Err(error) => {
                return Err(ControlRequestError::Failed(format!(
                    "{error_context}: 读取响应失败: {error}"
                )))
            }
        }
    }
}

fn parse_control_response(
    response: &[u8],
    error_context: &str,
) -> Result<serde_json::Value, ControlRequestError> {
    let response = String::from_utf8_lossy(response);
    if !response.starts_with("HTTP/1.1 200") {
        return Err(ControlRequestError::Failed(format!(
            "{error_context}: {response}"
        )));
    }
    let Some((_, body)) = response.split_once("\r\n\r\n") else {
        return Err(ControlRequestError::Failed(format!(
            "{error_context}: 响应缺少响应体"
        )));
    };
    serde_json::from_str::<serde_json::Value>(body).map_err(|e| {
        ControlRequestError::Failed(format!("{error_context}: 响应不是有效 JSON: {e}"))
    })
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    const HEADER_END: &[u8; 4] = b"\r\n\r\n";

    /// 启动一个只接受一条连接的本地 mock 后端，返回地址与处理线程。
    pub(crate) fn spawn_mock_listener<F, T>(handler: F) -> (String, JoinHandle<T>)
    where
        F: FnOnce(TcpStream) -> T + Send + 'static,
        T: Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock listener");
        let addr = listener
            .local_addr()
            .expect("mock listener addr")
            .to_string();
        let handle = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept mock connection");
            handler(stream)
        });
        (addr, handle)
    }

    /// 读取一条完整的 HTTP 请求（含按 Content-Length 读取请求体）。
    pub(crate) fn read_http_request(stream: &mut TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("set mock read timeout");
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut header_end = None;
        while header_end.is_none() {
            let n = stream.read(&mut chunk).expect("read mock request headers");
            if n == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..n]);
            header_end = find_header_end(&buffer);
        }
        let Some(header_end) = header_end else {
            return String::from_utf8_lossy(&buffer).into_owned();
        };
        let header = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
        let content_length = parse_content_length(&header);
        while buffer.len() < header_end + content_length {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buffer.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&buffer).into_owned()
    }

    pub(crate) fn write_json_response(stream: &mut TcpStream, status: u16, body: &str) {
        let payload = format!(
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream
            .write_all(payload.as_bytes())
            .expect("write mock response");
        stream.flush().expect("flush mock response");
    }

    fn find_header_end(buffer: &[u8]) -> Option<usize> {
        buffer
            .windows(4)
            .position(|w| w == HEADER_END)
            .map(|i| i + 4)
    }

    fn parse_content_length(header: &str) -> usize {
        header
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                if key.eq_ignore_ascii_case("content-length") {
                    value.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use super::test_support::{read_http_request, spawn_mock_listener, write_json_response};
    use super::{
        post_json_control_request_with_options, ControlRequestError, ControlRequestOptions,
        HttpControlEndpoint,
    };

    const TEST_CONTEXT: &str = "测试后台能力请求失败";

    fn endpoint(addr: &str) -> HttpControlEndpoint {
        HttpControlEndpoint::new(addr, "test-token")
    }

    #[test]
    fn waits_for_slow_backend_beyond_legacy_five_second_limit() {
        let (addr, backend) = spawn_mock_listener(|mut stream| {
            let request = read_http_request(&mut stream);
            let (_hold_tx, hold_rx) = mpsc::channel::<()>();
            let _ = hold_rx.recv_timeout(Duration::from_secs(6));
            write_json_response(&mut stream, 200, r#"{"text":"翻译完成"}"#);
            request
        });

        let started = Instant::now();
        let response = post_json_control_request_with_options(
            &endpoint(&addr),
            "/control",
            serde_json::json!({ "action": "invokeCapability" }),
            &ControlRequestOptions::default(),
            TEST_CONTEXT,
        )
        .expect("slow capability response should be accepted");

        assert_eq!(response["text"], "翻译完成");
        assert!(started.elapsed() >= Duration::from_secs(6));
        let _ = backend.join().expect("mock backend thread");
    }

    #[test]
    fn forwards_timeout_budget_header_to_backend() {
        let (addr, backend) = spawn_mock_listener(|mut stream| {
            let request = read_http_request(&mut stream);
            write_json_response(&mut stream, 200, r#"{"text":"ok"}"#);
            request
        });

        let options = ControlRequestOptions {
            forward_timeout_ms: Some(2500),
            ..Default::default()
        };
        let response = post_json_control_request_with_options(
            &endpoint(&addr),
            "/control",
            serde_json::json!({ "action": "invokeCapability" }),
            &options,
            TEST_CONTEXT,
        )
        .expect("budgeted request should succeed");

        assert_eq!(response["text"], "ok");
        let request = backend.join().expect("mock backend thread");
        assert!(
            request.contains("X-FW-Timeout-Ms: 2500"),
            "forwarded request missing timeout header: {request}"
        );
    }

    #[test]
    fn read_deadline_times_out_and_closes_backend_connection() {
        let (addr, backend) = spawn_mock_listener(|mut stream| {
            let _ = read_http_request(&mut stream);
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .expect("set backend read timeout");
            let mut probe = [0u8; 1];
            matches!(stream.read(&mut probe), Ok(0))
        });

        let options = ControlRequestOptions {
            read_timeout: Some(Duration::from_millis(250)),
            ..Default::default()
        };
        let started = Instant::now();
        let result = post_json_control_request_with_options(
            &endpoint(&addr),
            "/control",
            serde_json::json!({ "action": "invokeCapability" }),
            &options,
            TEST_CONTEXT,
        );
        let elapsed = started.elapsed();

        match result {
            Err(ControlRequestError::Timeout(message)) => {
                assert!(
                    message.contains("超时"),
                    "unexpected timeout message: {message}"
                );
            }
            Err(other) => panic!("expected timeout failure, got: {}", other.into_message()),
            Ok(value) => panic!("expected timeout failure, got response: {value}"),
        }
        assert!(
            (Duration::from_millis(250)..=Duration::from_millis(600)).contains(&elapsed),
            "timeout should happen near the 250ms deadline, elapsed: {elapsed:?}"
        );
        assert!(
            backend.join().expect("mock backend thread"),
            "backend connection should be closed after forward timeout"
        );
    }
}

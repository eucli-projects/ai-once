use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use serde::Deserialize;

const APP_CONTROL_PATH: &str = "/control";
const SINGLE_INSTANCE_IO_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppControlResponse {
    ok: bool,
    app_id: Option<String>,
    server_id: Option<String>,
    protocol_version: Option<u32>,
}

pub(crate) fn post_app_control_request(
    addr: &str,
    token: &str,
    action: &str,
    command: Option<&str>,
    expected_app_id: &str,
    expected_server_id: &str,
) -> bool {
    let mut body = serde_json::json!({ "action": action });
    if let Some(command) = command.map(str::trim).filter(|value| !value.is_empty()) {
        body["command"] = serde_json::Value::String(command.to_string());
    }

    let payload = body.to_string();
    let request = format!(
        "POST {APP_CONTROL_PATH} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-FW-Control-Token: {token}\r\nConnection: close\r\n\r\n{}",
        payload.len(),
        payload,
    );

    let Some(mut stream) = connect_single_instance(addr) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(SINGLE_INSTANCE_IO_TIMEOUT));
    let _ = stream.set_read_timeout(Some(SINGLE_INSTANCE_IO_TIMEOUT));
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut response = Vec::new();
    if stream.read_to_end(&mut response).is_err() {
        return false;
    }
    let response = String::from_utf8_lossy(&response);
    if !response.starts_with("HTTP/1.1 200") {
        return false;
    }
    let Some((_, response_body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    app_control_response_matches(response_body, expected_app_id, expected_server_id)
}

fn connect_single_instance(addr: &str) -> Option<TcpStream> {
    let addresses = addr.to_socket_addrs().ok()?;
    for socket_addr in addresses {
        if let Ok(stream) = TcpStream::connect_timeout(&socket_addr, SINGLE_INSTANCE_IO_TIMEOUT) {
            return Some(stream);
        }
    }
    None
}

fn app_control_response_matches(
    body: &str,
    expected_app_id: &str,
    expected_server_id: &str,
) -> bool {
    let Ok(value) = serde_json::from_str::<AppControlResponse>(body) else {
        return false;
    };
    value.ok
        && value.protocol_version == Some(1)
        && value.app_id.as_deref() == Some(expected_app_id)
        && value.server_id.as_deref() == Some(expected_server_id)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    use super::post_app_control_request;

    fn spawn_single_response_server(status: u16, response_body: &'static str) -> String {
        let listener =
            TcpListener::bind("127.0.0.1:0").expect("bind mock single-instance server");
        let addr = listener.local_addr().expect("mock server addr").to_string();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept control client");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let reply = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
            let _ = stream.flush();
        });
        addr
    }

    #[test]
    fn posts_single_instance_control_request_and_validates_reply() {
        let ok_addr = spawn_single_response_server(
            200,
            r#"{"ok":true,"appId":"ai-once","serverId":"single-instance","protocolVersion":1}"#,
        );
        assert!(post_app_control_request(
            &ok_addr,
            "single-token",
            "show",
            Some("new-prompt"),
            "ai-once",
            "single-instance"
        ));

        let mismatch_addr = spawn_single_response_server(
            200,
            r#"{"ok":true,"appId":"ai-once","serverId":"fw-control","protocolVersion":1}"#,
        );
        assert!(!post_app_control_request(
            &mismatch_addr,
            "single-token",
            "show",
            None,
            "ai-once",
            "single-instance"
        ));

        let err_addr =
            spawn_single_response_server(401, r#"{"ok":false,"error":"unauthorized"}"#);
        assert!(!post_app_control_request(
            &err_addr,
            "bad-token",
            "show",
            None,
            "ai-once",
            "single-instance"
        ));
    }
}

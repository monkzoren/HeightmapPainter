//! Live link to the Unreal Editor plugin (HeightmapPainterLink).
//!
//! The plugin serves a small HTTP API on the loopback interface. Requests go
//! through Rust rather than the webview's fetch so the webview never needs
//! network access, and so they carry no browser Origin: the plugin refuses any
//! request that has one, which keeps web pages in a browser from reaching it.
//! Only 127.0.0.1 and paths under /hp/ can be reached from here.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request, Response};

fn header<'a>(req: &'a Request<'_>, name: &str) -> Option<&'a str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

/// Path and query: /hp/..., only URL-safe characters.
fn valid_path(p: &str) -> bool {
    p.starts_with("/hp/")
        && p.len() < 2048
        && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"/?&=%_-.~:+".contains(&b))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn exchange(port: u16, method: &str, path: &str, body: &[u8], timeout: Duration) -> Result<(u16, Vec<u8>), String> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(1500))
        .map_err(|_| format!("Unreal is not answering on port {port}. Is the editor open with the Heightmap Painter Link plugin enabled?"))?;
    s.set_read_timeout(Some(timeout)).ok();
    s.set_write_timeout(Some(timeout)).ok();
    s.set_nodelay(true).ok();
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUser-Agent: HeightmapPainter\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    s.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    s.write_all(body).map_err(|e| e.to_string())?;
    s.flush().ok();

    let mut buf: Vec<u8> = Vec::with_capacity(64 * 1024);
    let mut chunk = vec![0u8; 256 * 1024];
    // headers
    let head_end = loop {
        if let Some(i) = find(&buf, b"\r\n\r\n") {
            break i;
        }
        let n = s.read(&mut chunk).map_err(|e| format!("Unreal did not answer: {e}"))?;
        if n == 0 {
            return Err("Unreal closed the connection".into());
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > 64 * 1024 && find(&buf, b"\r\n\r\n").is_none() {
            return Err("bad response header".into());
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let status: u16 = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or("bad response status")?;
    let mut len: Option<usize> = None;
    let mut chunked = false;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            if k == "content-length" {
                len = v.trim().parse().ok();
            } else if k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
        }
    }
    let mut data = buf.split_off(head_end + 4);
    match len {
        Some(n) => {
            while data.len() < n {
                let r = s.read(&mut chunk).map_err(|e| e.to_string())?;
                if r == 0 {
                    return Err("response cut short".into());
                }
                data.extend_from_slice(&chunk[..r]);
            }
            data.truncate(n);
        }
        None => loop {
            let r = s.read(&mut chunk).map_err(|e| e.to_string())?;
            if r == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..r]);
        },
    }
    if chunked {
        data = dechunk(&data)?;
    }
    Ok((status, data))
}

fn dechunk(mut d: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(d.len());
    loop {
        let e = find(d, b"\r\n").ok_or("bad chunk")?;
        let sz = usize::from_str_radix(String::from_utf8_lossy(&d[..e]).split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| "bad chunk size")?;
        d = &d[e + 2..];
        if sz == 0 {
            return Ok(out);
        }
        if d.len() < sz + 2 {
            return Err("chunk cut short".into());
        }
        out.extend_from_slice(&d[..sz]);
        d = &d[sz + 2..];
    }
}

/// Headers: x-port, x-method (GET/POST), x-path (/hp/...), x-timeout (seconds, optional).
/// Body: raw request body. Returns the raw response body, or the error text.
#[tauri::command]
pub async fn unreal_request(request: Request<'_>) -> Result<Response, String> {
    let port: u16 = header(&request, "x-port").and_then(|p| p.parse().ok()).filter(|p| *p >= 1024).ok_or("bad port")?;
    let method = match header(&request, "x-method").unwrap_or("GET") {
        "GET" => "GET",
        "POST" => "POST",
        _ => return Err("bad method".into()),
    };
    let path = header(&request, "x-path").filter(|p| valid_path(p)).ok_or("bad path")?.to_string();
    let secs: u64 = header(&request, "x-timeout").and_then(|t| t.parse().ok()).unwrap_or(30).clamp(1, 600);
    let body = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(_) => Vec::new(),
    };
    let (status, data) = tauri::async_runtime::spawn_blocking(move || exchange(port, method, &path, &body, Duration::from_secs(secs)))
        .await
        .map_err(|e| e.to_string())??;
    if !(200..300).contains(&status) {
        let msg = String::from_utf8_lossy(&data[..data.len().min(2000)]).to_string();
        return Err(if msg.trim().is_empty() { format!("Unreal answered {status}") } else { msg });
    }
    Ok(Response::new(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths() {
        assert!(valid_path("/hp/status"));
        assert!(valid_path("/hp/heights?landscape=%2FGame%2FMap.Map%3ALandscape_0&y0=0&y1=64"));
        assert!(!valid_path("/other"));
        assert!(!valid_path("/hp/a b"));
        assert!(!valid_path("/hp/\r\nX: y"));
    }
    #[test]
    fn chunks() {
        assert_eq!(dechunk(b"3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n").unwrap(), b"abcde");
    }
}

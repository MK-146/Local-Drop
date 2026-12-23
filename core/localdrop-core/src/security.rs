//! Session cookies, PIN checks, rate limiting, filename and MIME safety.
//! Behaviour follows protocol/concepts.md ("Authentication", "Brute-force protection").

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::Config;

type HmacSha256 = Hmac<Sha256>;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------- Cookies ----------

pub fn parse_cookies(headers: &HeaderMap) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for value in headers.get_all(axum::http::header::COOKIE) {
        let Ok(s) = value.to_str() else { continue };
        for part in s.split(';') {
            if let Some(idx) = part.find('=') {
                if idx == 0 {
                    continue;
                }
                let key = part[..idx].trim().to_string();
                let raw = part[idx + 1..].trim();
                let val = percent_encoding::percent_decode_str(raw)
                    .decode_utf8()
                    .map(|c| c.into_owned())
                    .unwrap_or_else(|_| raw.to_string());
                out.insert(key, val);
            }
        }
    }
    out
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SessionPayload {
    #[serde(rename = "roomId")]
    pub room_id: String,
    pub v: u64,
    #[serde(default)]
    pub iat: u64,
}

fn hmac_b64(secret: &[u8], data: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(data.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub fn sign_session(secret: &[u8], room_id: &str, version: u64) -> String {
    let payload = SessionPayload {
        room_id: room_id.to_string(),
        v: version,
        iat: now_ms(),
    };
    let data = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).expect("serializable"));
    let sig = hmac_b64(secret, &data);
    format!("{data}.{sig}")
}

pub fn verify_session(secret: &[u8], token: Option<&String>) -> Option<SessionPayload> {
    let token = token?;
    let (data, sig) = token.split_once('.')?;
    if sig.contains('.') {
        return None;
    }
    let sig_bytes = URL_SAFE_NO_PAD.decode(sig).ok()?;
    let mut mac = HmacSha256::new_from_slice(secret).ok()?;
    mac.update(data.as_bytes());
    mac.verify_slice(&sig_bytes).ok()?; // constant-time
    let json = URL_SAFE_NO_PAD.decode(data).ok()?;
    serde_json::from_slice(&json).ok()
}

pub fn is_request_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            v.split(',')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("https")
        })
        .unwrap_or(false)
}

pub fn session_cookie(config: &Config, headers: &HeaderMap, room_id: &str, version: u64) -> String {
    let token = sign_session(&config.session_secret, room_id, version);
    let mut parts = vec![
        format!("{}={}", config.cookie_name, encode_uri_component(&token)),
        "Path=/".into(),
        "HttpOnly".into(),
        "SameSite=Lax".into(),
        // Paired phones are remembered for 30 days when the PIN itself is remembered
        format!(
            "Max-Age={}",
            if config.state_file.is_some() {
                30 * 86_400
            } else {
                86_400
            }
        ),
    ];
    if is_request_https(headers) {
        parts.push("Secure".into());
    }
    parts.join("; ")
}

pub fn clear_session_cookie(config: &Config, headers: &HeaderMap) -> String {
    let mut parts = vec![
        format!("{}=", config.cookie_name),
        "Path=/".into(),
        "HttpOnly".into(),
        "SameSite=Lax".into(),
        "Max-Age=0".into(),
    ];
    if is_request_https(headers) {
        parts.push("Secure".into());
    }
    parts.join("; ")
}

// ---------- Client identity ----------

fn header_present(headers: &HeaderMap, name: &str) -> bool {
    headers.contains_key(name)
}

fn is_loopback_host(host: &str) -> bool {
    let name = if host.starts_with('[') {
        host.split_inclusive(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1" || name == "[::1]"
}

/// LAN mode only: request came straight from this machine, not through a proxy or tunnel.
pub fn is_direct_localhost(config: &Config, headers: &HeaderMap, peer: SocketAddr) -> bool {
    if config.public_mode || !config.local_dev_trust {
        return false;
    }
    if header_present(headers, "x-forwarded-for")
        || header_present(headers, "forwarded")
        || header_present(headers, "cf-connecting-ip")
    {
        return false;
    }
    // The browser on this PC also runs other people's pages. Refuse the ones that reach us
    // cross-site (CSRF) or through their own host name (DNS rebinding).
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if !get("host").map(is_loopback_host).unwrap_or(false) {
        return false;
    }
    if !matches!(
        get("sec-fetch-site"),
        None | Some("same-origin") | Some("none")
    ) {
        return false;
    }
    match peer.ip() {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .map(|m| m.is_loopback())
                    .unwrap_or(false)
        }
    }
}

/// Client IP for rate limiting. Mirrors Express "trust proxy N hops".
pub fn client_ip(config: &Config, headers: &HeaderMap, peer: SocketAddr) -> String {
    let socket_ip = match peer.ip() {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6))
            .to_string(),
        ip => ip.to_string(),
    };
    if config.trust_proxy > 0 {
        if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            let mut chain: Vec<String> = xff
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            chain.push(socket_ip);
            let idx = chain.len().saturating_sub(1 + config.trust_proxy);
            return chain[idx].clone();
        }
    }
    socket_ip
}

// ---------- Validation ----------

pub fn is_valid_room_id(id: &str) -> bool {
    (3..=24).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Reduce to a safe base name for looking up a stored file. Empty string = rejected.
pub fn sanitize_filename(name: &str) -> String {
    let cleaned = name.replace('\0', "");
    let cleaned = cleaned.trim();
    let base = cleaned.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if base.is_empty() || base == "." || base == ".." {
        return String::new();
    }
    // On Windows "name:stream" and wildcards are not plain file names
    if cfg!(windows) && base.contains([':', '*', '?', '"', '<', '>', '|']) {
        return String::new();
    }
    base.to_string()
}

/// Longest stored name in bytes: leaves room for " (123)" under the 255 limit of every file system.
const MAX_NAME_BYTES: usize = 200;

/// Turn any name a device sends into one that works on Windows, macOS, Linux and Android.
pub fn storage_filename(name: &str) -> String {
    let base = name.trim().rsplit(['/', '\\']).next().unwrap_or("");
    let mut out: String = base
        .chars()
        .filter(|c| !matches!(*c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    out = out.trim_start().trim_end_matches([' ', '.']).to_string();
    if out.is_empty() {
        return String::new();
    }
    // Hidden files and our private-rooms folder are never listed, so the file would seem lost
    let device = out
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (device.len() == 4
            && (device.starts_with("COM") || device.starts_with("LPT"))
            && device.as_bytes()[3].is_ascii_digit());
    if out.starts_with('.') || out == "_rooms" || reserved {
        out.insert(0, '_');
    }
    if out.len() > MAX_NAME_BYTES {
        let ext = match out.rfind('.') {
            Some(i) if i > 0 && out.len() - i <= 20 => out[i..].to_string(),
            _ => String::new(),
        };
        let mut cut = MAX_NAME_BYTES - ext.len();
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str(&ext);
    }
    out
}

pub fn extension_lower(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// MIME types allowed for inline preview. Never HTML, SVG, JS or XML.
pub fn safe_inline_mime(name: &str) -> Option<&'static str> {
    Some(match extension_lower(name).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime", // iPhone videos
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        _ => return None,
    })
}

/// Same character set as JavaScript `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
    const SET: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(s, SET).to_string()
}

// ---------- PIN checks and rate limiting ----------

/// Constant-time PIN comparison.
pub fn pins_match(candidate: &str, actual: &str) -> bool {
    if actual.is_empty() {
        return false;
    }
    let a = Sha256::digest(candidate.trim().as_bytes());
    let b = Sha256::digest(actual.as_bytes());
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

pub struct RateLimiter {
    max_attempts: u32,
    window: Duration,
    buckets: Mutex<HashMap<String, (u32, Instant)>>,
}

pub enum RateCheck {
    Allowed,
    Limited { retry_after_sec: u64 },
}

impl RateLimiter {
    pub fn new(max_attempts: u32, window_ms: u64) -> Self {
        Self {
            max_attempts,
            window: Duration::from_millis(window_ms),
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn check(&self, key: &str) -> RateCheck {
        let now = Instant::now();
        let mut b = self.buckets.lock().unwrap();
        let entry = b.entry(key.to_string()).or_insert((0, now + self.window));
        if now > entry.1 {
            *entry = (0, now + self.window);
        }
        if entry.0 >= self.max_attempts {
            let secs = entry.1.saturating_duration_since(now).as_secs_f64().ceil() as u64;
            return RateCheck::Limited {
                retry_after_sec: secs.max(1),
            };
        }
        RateCheck::Allowed
    }

    pub fn record_failure(&self, key: &str) {
        let now = Instant::now();
        let mut b = self.buckets.lock().unwrap();
        let entry = b.entry(key.to_string()).or_insert((0, now + self.window));
        if now > entry.1 {
            *entry = (0, now + self.window);
        }
        entry.0 += 1;
    }

    pub fn reset(&self, key: &str) {
        self.buckets.lock().unwrap().remove(key);
    }

    pub fn prune(&self) {
        let now = Instant::now();
        self.buckets
            .lock()
            .unwrap()
            .retain(|_, (_, reset_at)| now <= *reset_at);
    }
}

pub enum PinCheck {
    Ok,
    Wrong,
    Limited { retry_after_sec: u64 },
}

/// The single place a PIN is checked. HTTP verify, X-Session-PIN and WebSocket auth
/// all call this, so they share one counter per (client IP, room).
/// `room` is `Some((room_id, actual_pin))` when the room exists.
pub fn check_pin(
    limiter: &RateLimiter,
    ip: &str,
    room: Option<(&str, &str)>,
    requested_id: &str,
    candidate: &str,
) -> PinCheck {
    let key = format!("pin:{}:{}", ip, room.map(|r| r.0).unwrap_or(requested_id));
    if let RateCheck::Limited { retry_after_sec } = limiter.check(&key) {
        return PinCheck::Limited { retry_after_sec };
    }
    if let Some((_, actual)) = room {
        if pins_match(candidate, actual) {
            limiter.reset(&key);
            return PinCheck::Ok;
        }
    }
    limiter.record_failure(&key);
    PinCheck::Wrong
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_roundtrip_and_tamper() {
        let secret = b"secret";
        let t = sign_session(secret, "abc123", 3);
        let p = verify_session(secret, Some(&t)).unwrap();
        assert_eq!(p.room_id, "abc123");
        assert_eq!(p.v, 3);
        let mut bad = t.clone();
        bad.push('x');
        assert!(verify_session(secret, Some(&bad)).is_none());
        assert!(verify_session(b"other", Some(&t)).is_none());
    }

    #[test]
    fn sanitize() {
        assert_eq!(sanitize_filename("../../evil.txt"), "evil.txt");
        assert_eq!(sanitize_filename("a\\b\\c.png"), "c.png");
        assert_eq!(sanitize_filename(".."), "");
        assert_eq!(sanitize_filename("  "), "");
    }

    #[test]
    fn storage_names() {
        assert_eq!(storage_filename("../../a:b?.txt"), "a_b_.txt");
        assert_eq!(storage_filename("con.txt"), "_con.txt");
        assert_eq!(storage_filename("COM1"), "_COM1");
        assert_eq!(storage_filename("console.txt"), "console.txt");
        assert_eq!(storage_filename(".env"), "_.env");
        assert_eq!(storage_filename("..."), "");
        let long = storage_filename(&("फ".repeat(200) + ".jpeg"));
        assert!(long.len() <= 200 && long.ends_with(".jpeg"));
    }

    #[test]
    fn localhost_trust_needs_own_host_and_same_origin() {
        let config = Config::from_map(&HashMap::new());
        let peer: SocketAddr = "127.0.0.1:1".parse().unwrap();
        let h = |pairs: &[(&'static str, &'static str)]| {
            pairs
                .iter()
                .map(|(k, v)| (axum::http::HeaderName::from_static(k), v.parse().unwrap()))
                .collect::<HeaderMap>()
        };
        assert!(is_direct_localhost(
            &config,
            &h(&[
                ("host", "localhost:5050"),
                ("sec-fetch-site", "same-origin")
            ]),
            peer
        ));
        assert!(is_direct_localhost(
            &config,
            &h(&[("host", "[::1]:5050")]),
            peer
        ));
        assert!(!is_direct_localhost(
            &config,
            &h(&[("host", "evil.example:5050")]),
            peer
        ));
        assert!(!is_direct_localhost(
            &config,
            &h(&[("host", "localhost.evil.example")]),
            peer
        ));
        assert!(!is_direct_localhost(
            &config,
            &h(&[("host", "localhost:5050"), ("sec-fetch-site", "cross-site")]),
            peer
        ));
        assert!(!is_direct_localhost(
            &config,
            &h(&[("host", "localhost")]),
            "192.168.1.5:1".parse().unwrap()
        ));
    }

    #[test]
    fn pin_lockout_even_for_correct_pin() {
        let l = RateLimiter::new(3, 60_000);
        for _ in 0..3 {
            assert!(matches!(
                check_pin(&l, "1.2.3.4", Some(("r1", "123456")), "r1", "000000"),
                PinCheck::Wrong
            ));
        }
        assert!(matches!(
            check_pin(&l, "1.2.3.4", Some(("r1", "123456")), "r1", "123456"),
            PinCheck::Limited { .. }
        ));
        assert!(matches!(
            check_pin(&l, "5.6.7.8", Some(("r1", "123456")), "r1", " 123456 "),
            PinCheck::Ok
        ));
    }

    #[test]
    fn encode_like_js() {
        assert_eq!(
            encode_uri_component("a b/ü(1).txt"),
            "a%20b%2F%C3%BC(1).txt"
        );
    }
}

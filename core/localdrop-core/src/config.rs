//! Server settings. Same environment variable names as `legacy-node/.env.example`.

use std::collections::HashMap;
use std::path::PathBuf;

const MB: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    pub public_mode: bool,
    /// LAN mode only: a direct request from 127.0.0.1 needs no PIN.
    pub local_dev_trust: bool,
    /// Number of reverse-proxy hops to trust for the client IP (0 = none).
    pub trust_proxy: usize,
    /// Fixed public URL for QR codes, without trailing slash.
    pub public_url: Option<String>,
    /// Extra allowed WebSocket origins, lowercased, without trailing slash.
    pub allowed_origins: Vec<String>,
    /// Fixed PIN for the `main` room in LAN mode.
    pub default_pin: Option<String>,
    pub session_secret: Vec<u8>,
    pub received_dir: PathBuf,
    pub web_ui_dir: PathBuf,
    pub disk_buffer_size: usize,
    pub max_file_size_bytes: u64,
    /// 0 = unlimited.
    pub max_total_storage_bytes: u64,
    pub max_files_per_upload: usize,
    /// 0 = disabled.
    pub file_ttl_ms: u64,
    /// 0 = disabled.
    pub room_idle_ttl_ms: u64,
    pub pin_rate_limit_max: u32,
    pub pin_rate_limit_window_ms: u64,
    pub room_create_rate_limit_max: u32,
    pub room_create_rate_limit_window_ms: u64,
    pub cookie_name: String,
}

fn parse_bool(v: Option<&String>, default: bool) -> bool {
    match v.map(|s| s.trim()) {
        None | Some("") => default,
        Some(s) => s.eq_ignore_ascii_case("true") || s == "1",
    }
}

fn parse_num<T: std::str::FromStr>(v: Option<&String>, default: T) -> T {
    match v.map(|s| s.trim()) {
        None | Some("") => default,
        Some(s) => s.parse().unwrap_or(default),
    }
}

impl Config {
    /// Build from the process environment.
    pub fn from_env() -> Self {
        Self::from_map(&std::env::vars().collect())
    }

    /// Build from a key/value map (used by tests and embedding apps).
    pub fn from_map(env: &HashMap<String, String>) -> Self {
        let get = |k: &str| env.get(k);
        let public_mode = parse_bool(get("PUBLIC_MODE"), false);

        let max_file_mb: u64 = parse_num(get("MAX_FILE_SIZE_MB"), if public_mode { 100 } else { 0 });
        let max_total_mb: u64 = parse_num(get("MAX_TOTAL_STORAGE_MB"), if public_mode { 500 } else { 0 });
        let pin_max: u32 = parse_num(get("PIN_RATE_LIMIT_MAX"), 8);
        let pin_window: u64 = parse_num(get("PIN_RATE_LIMIT_WINDOW_MS"), 5 * 60 * 1000);

        let session_secret = match get("SESSION_SECRET").filter(|s| !s.is_empty()) {
            Some(s) => s.as_bytes().to_vec(),
            None => {
                let mut b = vec![0u8; 32];
                rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut b);
                b
            }
        };

        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let abs = |p: &str| {
            let pb = PathBuf::from(p);
            if pb.is_absolute() { pb } else { cwd.join(pb) }
        };

        Config {
            port: parse_num(get("PORT"), 5050),
            public_mode,
            local_dev_trust: if public_mode { false } else { parse_bool(get("LOCAL_DEV_TRUST"), true) },
            trust_proxy: parse_num(get("TRUST_PROXY"), if public_mode { 1 } else { 0 }),
            public_url: get("PUBLIC_URL")
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty()),
            allowed_origins: get("ALLOWED_ORIGINS")
                .map(|s| {
                    s.split(',')
                        .map(|o| o.trim().trim_end_matches('/').to_lowercase())
                        .filter(|o| !o.is_empty())
                        .collect()
                })
                .unwrap_or_default(),
            default_pin: get("PIN").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            session_secret,
            received_dir: abs(get("RECEIVED_DIR").map(String::as_str).filter(|s| !s.is_empty()).unwrap_or("received_files")),
            web_ui_dir: abs(get("WEB_UI_DIR").map(String::as_str).filter(|s| !s.is_empty()).unwrap_or("web-ui")),
            disk_buffer_size: 4 * 1024 * 1024,
            // "Unlimited" per file is capped at 100 GB, as in legacy-node
            max_file_size_bytes: if max_file_mb > 0 { max_file_mb * MB } else { 100 * 1024 * MB },
            max_total_storage_bytes: max_total_mb * MB,
            max_files_per_upload: parse_num(get("MAX_FILES_PER_UPLOAD"), 50),
            file_ttl_ms: parse_num::<u64>(get("FILE_TTL_MINUTES"), if public_mode { 30 } else { 0 }) * 60_000,
            room_idle_ttl_ms: parse_num::<u64>(get("ROOM_IDLE_TTL_MINUTES"), if public_mode { 120 } else { 0 }) * 60_000,
            pin_rate_limit_max: pin_max,
            pin_rate_limit_window_ms: pin_window,
            room_create_rate_limit_max: parse_num(get("ROOM_CREATE_RATE_LIMIT_MAX"), pin_max),
            room_create_rate_limit_window_ms: parse_num(get("ROOM_CREATE_RATE_LIMIT_WINDOW_MS"), pin_window),
            cookie_name: "localdrop_session".to_string(),
        }
    }
}

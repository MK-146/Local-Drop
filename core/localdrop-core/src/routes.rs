//! HTTP API. Behaviour follows protocol/http-api.md.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;

use axum::body::{Body, Bytes};
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequestParts, Multipart, Path, Query, Request, State,
};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::Router;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tower_http::services::ServeDir;

use crate::hub;
use crate::net::{hostname, network_addresses, qr_data_url};
use crate::rooms::{truncate, DEFAULT_ROOM_ID};
use crate::security::{
    check_pin, clear_session_cookie, client_ip, encode_uri_component, is_direct_localhost,
    is_valid_room_id, parse_cookies, safe_inline_mime, sanitize_filename, session_cookie,
    verify_session, PinCheck, RateCheck,
};
use crate::storage::{directory_size, format_bytes, list_room_files, FileInfo, PartFile};
use crate::{SharedState, TransferGuard};

const JSON_BODY_LIMIT: usize = 1024 * 1024;
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

type Q = Query<HashMap<String, String>>;
type Peer = ConnectInfo<SocketAddr>;

pub fn router(state: SharedState) -> Router {
    let web_ui = state.config.web_ui_dir.clone();
    Router::new()
        .route("/", get(root))
        .route("/r/{room_id}", get(index_html))
        .route("/health", get(health))
        .route("/api/bootstrap", get(bootstrap))
        .route("/api/rooms", post(create_room))
        .route("/api/auth/verify", post(verify_pin))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/regenerate-pin", post(regenerate_pin))
        .route("/api/info", get(info))
        .route("/api/qr", get(qr))
        .route("/api/files", get(list_files))
        .route("/api/files/{filename}", delete(delete_file))
        .route(
            "/api/upload",
            post(upload).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/download/{filename}", get(download))
        .route("/api/open-folder", post(open_folder))
        .route(
            "/api/clipboard",
            get(clipboard_list)
                .post(clipboard_add)
                .delete(clipboard_clear),
        )
        .route("/api/clipboard/{id}", delete(clipboard_delete))
        .fallback_service(ServeDir::new(web_ui))
        .layer(DefaultBodyLimit::max(JSON_BODY_LIMIT))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            guard_and_headers,
        ))
        .with_state(state)
}

// ---------- helpers ----------

async fn guard_and_headers(State(state): State<SharedState>, req: Request, next: Next) -> Response {
    let is_api = req.uri().path().starts_with("/api/");
    let is_write = !matches!(
        *req.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    );
    // Browsers send Origin with every write: pages of other sites get nothing done here
    let mut res = if is_api && is_write && !hub::is_allowed_origin(&state.config, req.headers()) {
        err(StatusCode::FORBIDDEN, "Request from another site refused")
    } else {
        next.run(req).await
    };
    let h = res.headers_mut();
    // API data is private; the web UI must be re-checked so an app update shows at once
    h.entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static(if is_api {
            "no-store"
        } else {
            "no-cache"
        }));
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("referrer-policy", "no-referrer"),
        ("content-security-policy", CSP),
    ] {
        // Routes may set a stricter value (e.g. sandboxed inline preview): keep theirs
        h.entry(name).or_insert(HeaderValue::from_static(value));
    }
    res
}

fn json_resp(status: StatusCode, value: Value) -> Response {
    (status, axum::Json(value)).into_response()
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    json_resp(status, json!({ "error": msg.into() }))
}

fn with_cookie(mut res: Response, cookie: String) -> Response {
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        res.headers_mut().append(header::SET_COOKIE, v);
    }
    res
}

fn rate_limited(retry_after_sec: u64, body: Value) -> Response {
    let mut res = json_resp(StatusCode::TOO_MANY_REQUESTS, body);
    res.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(retry_after_sec));
    res
}

/// Parse a JSON body like Express `express.json()`: empty or non-JSON content type = `{}`.
fn parse_json(headers: &HeaderMap, body: &Bytes) -> Result<Value, Response> {
    if body.is_empty() {
        return Ok(json!({}));
    }
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("json"))
        .unwrap_or(false);
    if !is_json {
        return Ok(json!({}));
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(v) if v.is_object() => Ok(v),
        Ok(_) => Ok(json!({})),
        Err(_) => Err(err(StatusCode::BAD_REQUEST, "Invalid JSON request body")),
    }
}

fn value_str(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

enum Auth {
    Ok(String),
    Limited(u64),
    Denied,
}

/// Room access by cookie, then X-Session-PIN header, then localhost trust (protocol/concepts.md).
fn resolve_auth(
    state: &SharedState,
    headers: &HeaderMap,
    peer: SocketAddr,
    query: &HashMap<String, String>,
    body_room: Option<String>,
) -> Auth {
    let config = &state.config;
    let requested = query
        .get("room")
        .cloned()
        .or_else(|| header_str(headers, "x-room-id").map(str::to_string))
        .or(body_room)
        .filter(|s| !s.is_empty());

    let cookies = parse_cookies(headers);
    if let Some(p) = verify_session(&config.session_secret, cookies.get(&config.cookie_name)) {
        let rooms = state.rooms.lock().unwrap();
        if let Some(room) = rooms.get(&p.room_id) {
            if room.session_version == p.v
                && requested.as_deref().map(|r| r == room.id).unwrap_or(true)
            {
                return Auth::Ok(room.id.clone());
            }
        }
    }

    let default_target = || {
        requested
            .clone()
            .or_else(|| (!config.public_mode).then(|| DEFAULT_ROOM_ID.to_string()))
    };

    if let Some(pin) = header_str(headers, "x-session-pin").filter(|p| !p.is_empty()) {
        let target = default_target().unwrap_or_default();
        let room = state
            .rooms
            .lock()
            .unwrap()
            .get(&target)
            .map(|r| (r.id.clone(), r.pin.clone()));
        let ip = client_ip(config, headers, peer);
        match check_pin(
            &state.pin_limiter,
            &ip,
            room.as_ref().map(|r| (r.0.as_str(), r.1.as_str())),
            &target,
            pin,
        ) {
            PinCheck::Ok => return Auth::Ok(room.expect("Ok implies room").0),
            PinCheck::Limited { retry_after_sec } => return Auth::Limited(retry_after_sec),
            PinCheck::Wrong => {}
        }
    }

    if is_direct_localhost(config, headers, peer) {
        if let Some(target) = default_target() {
            if state.rooms.lock().unwrap().get(&target).is_some() {
                return Auth::Ok(target);
            }
        }
    }
    Auth::Denied
}

fn require_auth(
    state: &SharedState,
    headers: &HeaderMap,
    peer: SocketAddr,
    query: &HashMap<String, String>,
    body_room: Option<String>,
) -> Result<String, Response> {
    match resolve_auth(state, headers, peer, query, body_room) {
        Auth::Ok(room_id) => {
            if let Some(r) = state.rooms.lock().unwrap().get_mut(&room_id) {
                r.touch();
            }
            Ok(room_id)
        }
        Auth::Limited(secs) => Err(rate_limited(
            secs,
            json!({ "error": format!("Too many incorrect attempts. Try again in {secs}s.") }),
        )),
        Auth::Denied => Err(json_resp(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Unauthorized: Valid Room & 6-Digit PIN required", "needAuth": true, "publicMode": state.config.public_mode }),
        )),
    }
}

fn limits_json(state: &SharedState) -> Value {
    json!({
        "maxFileSizeBytes": state.config.max_file_size_bytes,
        "maxTotalStorageBytes": state.config.max_total_storage_bytes,
        "fileTtlMinutes": (state.config.file_ttl_ms as f64 / 60_000.0).round() as u64,
    })
}

fn public_origin(state: &SharedState, headers: &HeaderMap) -> String {
    if let Some(u) = &state.config.public_url {
        return u.clone();
    }
    let host = header_str(headers, "host").unwrap_or("localhost");
    let proto = header_str(headers, "x-forwarded-proto")
        .map(|p| p.split(',').next().unwrap_or("http").trim().to_string())
        .unwrap_or_else(|| "http".into());
    format!("{proto}://{host}")
}

fn pair_urls(base: &str, room_id: &str, is_default: bool, pin: &str) -> (String, String) {
    let q = if is_default {
        String::new()
    } else {
        format!("?room={}", encode_uri_component(room_id))
    };
    (format!("{base}/{q}#pin={pin}"), format!("{base}/{q}"))
}

// ---------- web UI + WebSocket ----------

async fn index_html(State(state): State<SharedState>) -> Response {
    match tokio::fs::read_to_string(state.config.web_ui_dir.join("index.html")).await {
        Ok(html) => Html(html).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "Web UI not found").into_response(),
    }
}

/// `/` serves the web UI, or upgrades to a WebSocket when asked.
async fn root(State(state): State<SharedState>, ConnectInfo(peer): Peer, req: Request) -> Response {
    let is_upgrade = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    if !is_upgrade {
        return index_html(State(state)).await;
    }

    let (mut parts, _body) = req.into_parts();
    if !hub::is_allowed_origin(&state.config, &parts.headers) {
        return (StatusCode::FORBIDDEN, "Forbidden Origin").into_response();
    }
    let requested_room = parts.uri.query().and_then(|q| {
        q.split('&').find_map(|kv| {
            let (k, v) = kv.split_once('=')?;
            (k == "room").then(|| {
                percent_encoding::percent_decode_str(v)
                    .decode_utf8_lossy()
                    .into_owned()
            })
        })
    });
    let headers = parts.headers.clone();
    match axum::extract::ws::WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
        Ok(ws) => ws.max_message_size(1024 * 1024).on_upgrade(move |socket| {
            hub::handle_socket(state, socket, peer, headers, requested_room)
        }),
        Err(rejection) => rejection.into_response(),
    }
}

// ---------- health, bootstrap, rooms, auth ----------

async fn health(State(state): State<SharedState>) -> Response {
    let active = state.rooms.lock().unwrap().rooms.len();
    json_resp(
        StatusCode::OK,
        json!({
            "status": "ok",
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": crate::PROTOCOL_VERSION,
            "mode": if state.config.public_mode { "public" } else { "local" },
            "uptimeSec": state.started.elapsed().as_secs_f64().round() as u64,
            "activeRooms": active,
        }),
    )
}

async fn bootstrap(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let auth = resolve_auth(&state, &headers, peer, &q, None);
    let current = match &auth {
        Auth::Ok(id) => Value::String(id.clone()),
        _ => Value::Null,
    };
    json_resp(
        StatusCode::OK,
        json!({
            "publicMode": state.config.public_mode,
            "defaultRoomId": if state.config.public_mode { Value::Null } else { Value::String(DEFAULT_ROOM_ID.into()) },
            "isAuthorized": matches!(auth, Auth::Ok(_)),
            "currentRoomId": current,
            "limits": limits_json(&state),
        }),
    )
}

async fn create_room(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
    body: Bytes,
) -> Response {
    // On a home server a room uses the owner's disk: only paired devices may open one
    if !state.config.public_mode {
        if let Err(r) = require_auth(&state, &headers, peer, &q, None) {
            return r;
        }
    }
    let body = match parse_json(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let ip = client_ip(&state.config, &headers, peer);
    let key = format!("create:{ip}");
    if let RateCheck::Limited { retry_after_sec } = state.create_limiter.check(&key) {
        return rate_limited(
            retry_after_sec,
            json!({ "error": format!("Too many rooms created. Try again in {retry_after_sec}s.") }),
        );
    }
    state.create_limiter.record_failure(&key);

    let name = body
        .get("name")
        .and_then(|n| n.as_str())
        .map(|n| truncate(n.trim(), 40))
        .filter(|n| !n.is_empty());
    let (id, name, pin, version) = {
        let mut rooms = state.rooms.lock().unwrap();
        match rooms.create_room(None, name, None, false) {
            Ok(r) => (
                r.id.clone(),
                r.name.clone(),
                r.pin.clone(),
                r.session_version,
            ),
            Err(_) => return err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"),
        }
    };
    let res = json_resp(
        StatusCode::CREATED,
        json!({ "success": true, "room": { "id": id, "name": name, "pin": pin } }),
    );
    with_cookie(res, session_cookie(&state.config, &headers, &id, version))
}

async fn verify_pin(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let body = match parse_json(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let default_id = if state.config.public_mode {
        ""
    } else {
        DEFAULT_ROOM_ID
    };
    let room_id = value_str(body.get("roomId"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_id.to_string())
        .trim()
        .to_lowercase();
    if !is_valid_room_id(&room_id) {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "success": false, "error": "Invalid Room Code format" }),
        );
    }
    let pin = value_str(body.get("pin")).unwrap_or_default();

    let room = state.rooms.lock().unwrap().get(&room_id).map(|r| {
        (
            r.id.clone(),
            r.pin.clone(),
            r.name.clone(),
            r.session_version,
        )
    });
    let ip = client_ip(&state.config, &headers, peer);
    match check_pin(
        &state.pin_limiter,
        &ip,
        room.as_ref().map(|r| (r.0.as_str(), r.1.as_str())),
        &room_id,
        &pin,
    ) {
        PinCheck::Limited { retry_after_sec } => rate_limited(
            retry_after_sec,
            json!({ "success": false, "error": format!("Too many incorrect attempts. Try again in {retry_after_sec}s.") }),
        ),
        PinCheck::Wrong => json_resp(
            StatusCode::UNAUTHORIZED,
            json!({ "success": false, "error": "Incorrect Room Code or 6-digit PIN" }),
        ),
        PinCheck::Ok => {
            let (id, pin, name, version) = room.expect("Ok implies room");
            if let Some(r) = state.rooms.lock().unwrap().get_mut(&id) {
                r.touch();
            }
            let res = json_resp(
                StatusCode::OK,
                json!({ "success": true, "roomId": id, "roomName": name, "pin": pin }),
            );
            with_cookie(res, session_cookie(&state.config, &headers, &id, version))
        }
    }
}

async fn logout(State(state): State<SharedState>, headers: HeaderMap) -> Response {
    with_cookie(
        json_resp(StatusCode::OK, json!({ "success": true })),
        clear_session_cookie(&state.config, &headers),
    )
}

async fn regenerate_pin(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let (pin, version) = {
        let mut rooms = state.rooms.lock().unwrap();
        let pin = rooms.regenerate_pin(&room_id).unwrap_or_default();
        (
            pin,
            rooms.get(&room_id).map(|r| r.session_version).unwrap_or(0),
        )
    };
    state.kick_room_clients(&room_id);
    let res = json_resp(
        StatusCode::OK,
        json!({ "success": true, "roomId": room_id, "pin": pin }),
    );
    with_cookie(
        res,
        session_cookie(&state.config, &headers, &room_id, version),
    )
}

// ---------- info + QR ----------

async fn info(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let config = &state.config;
    let addresses = if config.public_mode {
        Vec::new()
    } else {
        network_addresses()
    };
    let primary_ip = addresses
        .first()
        .map(|a| a.ip.clone())
        .unwrap_or_else(|| "127.0.0.1".into());
    let is_local = is_direct_localhost(config, &headers, peer);
    let base = if config.public_mode || !is_local {
        public_origin(&state, &headers)
    } else {
        format!("http://{primary_ip}:{}", config.port)
    };

    let (room_name, pin, is_default, dir, devices) = {
        let rooms = state.rooms.lock().unwrap();
        let Some(r) = rooms.get(&room_id) else {
            return err(StatusCode::NOT_FOUND, "Room not found");
        };
        (
            r.name.clone(),
            r.pin.clone(),
            r.is_default,
            r.dir.clone(),
            r.devices.clone(),
        )
    };
    let (pair_url, plain_url) = pair_urls(&base, &room_id, is_default, &pin);
    let qr = qr_data_url(&pair_url).unwrap_or_default();

    json_resp(
        StatusCode::OK,
        json!({
            "hostname": if config.public_mode { "Cloud Relay".to_string() } else { hostname() },
            "publicMode": config.public_mode,
            "isLocalHostClient": is_local,
            "port": config.port,
            "primaryIp": primary_ip,
            "baseUrl": base,
            "url": pair_url,
            "plainUrl": plain_url,
            "pairUrl": pair_url,
            "addresses": addresses,
            "qrCodeDataUrl": qr,
            "room": { "id": room_id, "name": room_name, "isDefault": is_default, "pin": pin },
            "activeClients": devices.len(),
            "devices": devices,
            "saveDirectory": if config.public_mode { Value::Null } else { Value::String(dir.to_string_lossy().into_owned()) },
            "limits": limits_json(&state),
        }),
    )
}

async fn qr(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let mut base = public_origin(&state, &headers);
    if let Some(ip) = q.get("ip") {
        if !state.config.public_mode && network_addresses().iter().any(|a| &a.ip == ip) {
            base = format!("http://{ip}:{}", state.config.port);
        }
    }
    let (pin, is_default) = {
        let rooms = state.rooms.lock().unwrap();
        let Some(r) = rooms.get(&room_id) else {
            return err(StatusCode::NOT_FOUND, "Room not found");
        };
        (r.pin.clone(), r.is_default)
    };
    let (pair_url, _) = pair_urls(&base, &room_id, is_default, &pin);
    match qr_data_url(&pair_url) {
        Some(qr) => json_resp(
            StatusCode::OK,
            json!({ "qrCodeDataUrl": qr, "pairUrl": pair_url }),
        ),
        None => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to generate QR code",
        ),
    }
}

// ---------- files ----------

async fn list_files(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let room = state.rooms.lock().unwrap().get(&room_id).cloned();
    match room {
        Some(r) => json_resp(StatusCode::OK, json!({ "files": list_room_files(&r) })),
        None => err(StatusCode::INTERNAL_SERVER_ERROR, "Failed to list files"),
    }
}

fn room_dir(state: &SharedState, room_id: &str) -> Option<std::path::PathBuf> {
    state
        .rooms
        .lock()
        .unwrap()
        .get(room_id)
        .map(|r| r.dir.clone())
}

enum UploadError {
    TooLarge,
    TooMany,
    Quota,
    Malformed,
    DiskFull,
    Io,
}

impl From<std::io::Error> for UploadError {
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded => {
                UploadError::DiskFull
            }
            _ => {
                eprintln!("Upload failed: {e}");
                UploadError::Io
            }
        }
    }
}

/// Releases this upload's share of the global in-flight counter, whatever happens.
struct InFlight<'a> {
    state: &'a SharedState,
    bytes: u64,
}

impl InFlight<'_> {
    fn add(&mut self, n: u64) -> u64 {
        self.bytes += n;
        self.state.in_flight_bytes.fetch_add(n, Ordering::SeqCst) + n
    }
    fn release(&mut self) {
        self.state
            .in_flight_bytes
            .fetch_sub(self.bytes, Ordering::SeqCst);
        self.bytes = 0;
    }
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.release();
    }
}

async fn upload(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
    multipart: Result<Multipart, axum::extract::multipart::MultipartRejection>,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let mut multipart = match multipart {
        Ok(m) => m,
        Err(_) => return err(StatusCode::BAD_REQUEST, "No files were uploaded"),
    };
    let _transfer = TransferGuard::new(&state);
    let config = &state.config;
    let Some(dir) = room_dir(&state, &room_id) else {
        return err(StatusCode::INTERNAL_SERVER_ERROR, "Room context missing");
    };
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
    }

    let max_total = config.max_total_storage_bytes;
    let quota_msg = || {
        format!(
            "Server storage limit ({}) reached. Delete old files or wait for auto-cleanup.",
            format_bytes(max_total)
        )
    };

    // Quick pre-check from Content-Length before reading anything
    let mut base_usage = 0u64;
    if max_total > 0 {
        let content_length: u64 = header_str(&headers, "content-length")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        base_usage = directory_size(&config.received_dir);
        if base_usage + state.in_flight_bytes.load(Ordering::SeqCst) + content_length > max_total {
            return err(StatusCode::INSUFFICIENT_STORAGE, quota_msg());
        }
    }

    const DRAIN_CAP: u64 = 256 * 1024 * 1024;
    let mut drained = 0u64;
    let mut failure: Option<UploadError> = None;
    // Finished files wait here, still hidden, until the whole request has succeeded
    let mut finished: Vec<(PartFile, String, u64)> = Vec::new();
    let mut file_count = 0usize;
    let mut in_flight = InFlight {
        state: &state,
        bytes: 0,
    };

    'fields: loop {
        let mut field = match multipart.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(_) => {
                failure.get_or_insert(UploadError::Malformed);
                break;
            }
        };

        let is_file =
            failure.is_none() && field.name() == Some("files") && field.file_name().is_some();
        if is_file {
            file_count += 1;
            if file_count > config.max_files_per_upload {
                failure = Some(UploadError::TooMany);
            }
        }

        if is_file && failure.is_none() {
            let original = field.file_name().unwrap_or_default().to_string();
            if max_total > 0 {
                base_usage = directory_size(&config.received_dir);
            }
            match PartFile::create(&dir) {
                Err(e) => failure = Some(e.into()),
                Ok((part, std_file)) => {
                    let mut out = tokio::io::BufWriter::with_capacity(
                        config.disk_buffer_size,
                        tokio::fs::File::from_std(std_file),
                    );
                    let mut size = 0u64;
                    loop {
                        match field.chunk().await {
                            Ok(Some(chunk)) => {
                                size += chunk.len() as u64;
                                if size > config.max_file_size_bytes {
                                    failure = Some(UploadError::TooLarge);
                                    break;
                                }
                                let total_in_flight = in_flight.add(chunk.len() as u64);
                                if max_total > 0 && base_usage + total_in_flight > max_total {
                                    failure = Some(UploadError::Quota);
                                    break;
                                }
                                if let Err(e) = out.write_all(&chunk).await {
                                    failure = Some(e.into());
                                    break;
                                }
                            }
                            Ok(None) => break,
                            Err(_) => {
                                failure = Some(UploadError::Malformed);
                                break;
                            }
                        }
                    }
                    if failure.is_none() {
                        if let Err(e) = out.flush().await {
                            failure = Some(e.into());
                        }
                    }
                    drop(out);
                    if failure.is_none() {
                        finished.push((part, original, size));
                        continue 'fields;
                    }
                }
            }
        }

        // Skip this field (text field, or after an error): read and discard so the
        // client can finish sending and receive our response.
        while let Ok(Some(chunk)) = field.chunk().await {
            drained += chunk.len() as u64;
            if drained > DRAIN_CAP {
                break 'fields;
            }
        }
    }

    let mut uploaded: Vec<FileInfo> = Vec::new();
    if failure.is_none() {
        for (part, original, size) in finished {
            match part.commit(&dir, &original) {
                Ok((name, mtime)) => {
                    uploaded.push(FileInfo::new(&name, size, mtime, &room_id, false))
                }
                Err(e) => {
                    failure = Some(e.into());
                    break;
                }
            }
        }
    }
    drop(in_flight);

    if let Some(failure) = failure {
        // A failed request keeps none of its files
        for f in &uploaded {
            let _ = tokio::fs::remove_file(dir.join(&f.name)).await;
        }
        return match failure {
            UploadError::TooLarge => err(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!(
                    "File exceeds maximum allowed size ({})",
                    format_bytes(config.max_file_size_bytes)
                ),
            ),
            UploadError::TooMany => err(
                StatusCode::BAD_REQUEST,
                format!(
                    "Too many files in one upload (max {})",
                    config.max_files_per_upload
                ),
            ),
            UploadError::Quota => err(StatusCode::INSUFFICIENT_STORAGE, quota_msg()),
            UploadError::DiskFull => err(
                StatusCode::INSUFFICIENT_STORAGE,
                "The receiving device has run out of storage space",
            ),
            UploadError::Malformed if file_count == 0 => {
                err(StatusCode::BAD_REQUEST, "No files were uploaded")
            }
            UploadError::Malformed => err(StatusCode::BAD_REQUEST, "Invalid multipart body"),
            UploadError::Io => err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"),
        };
    }

    if uploaded.is_empty() {
        return err(StatusCode::BAD_REQUEST, "No files were uploaded");
    }

    state.broadcast(&room_id, "files_received", json!({ "files": uploaded }));
    json_resp(
        StatusCode::OK,
        json!({ "success": true, "message": format!("Successfully uploaded {} file(s)", uploaded.len()), "files": uploaded }),
    )
}

enum Range {
    /// First and last byte, inclusive.
    Bytes(u64, u64),
    Unsatisfiable,
    /// Not a form we support (several ranges, other units): send the whole file.
    Ignore,
}

fn parse_range(value: &str, total: u64) -> Range {
    let Some((from, to)) = value
        .trim()
        .strip_prefix("bytes=")
        .filter(|v| !v.contains(','))
        .and_then(|v| v.split_once('-'))
    else {
        return Range::Ignore;
    };
    let (from, to) = (from.trim(), to.trim());
    let (start, end) = match (from.parse::<u64>(), to.parse::<u64>()) {
        (Ok(a), Ok(b)) if a <= b => (a, b),
        (Ok(a), Err(_)) if to.is_empty() => (a, u64::MAX),
        (Err(_), Ok(n)) if from.is_empty() && n > 0 => (total.saturating_sub(n), u64::MAX),
        (Err(_), Ok(0)) if from.is_empty() => return Range::Unsatisfiable,
        _ => return Range::Ignore,
    };
    if start >= total {
        return Range::Unsatisfiable;
    }
    Range::Bytes(start, end.min(total - 1))
}

async fn download(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
    Path(filename): Path<String>,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let name = sanitize_filename(&filename);
    if name.is_empty() {
        return (StatusCode::BAD_REQUEST, "Invalid filename").into_response();
    }
    let Some(dir) = room_dir(&state, &room_id) else {
        return (StatusCode::NOT_FOUND, "File not found").into_response();
    };
    let path = dir.join(&name);
    let meta = match tokio::fs::metadata(&path).await {
        Ok(m) if m.is_file() => m,
        _ => return (StatusCode::NOT_FOUND, "File not found").into_response(),
    };
    let mut file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "File not found").into_response(),
    };

    // Ranges: Safari needs them to play video, and browsers use them to resume a cut-off download
    let total = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let etag = format!("\"{total:x}-{mtime:x}\"");
    let unchanged = header_str(&headers, "if-range")
        .map(|v| v == etag)
        .unwrap_or(true);
    let range = match header_str(&headers, "range")
        .filter(|_| unchanged)
        .map(|v| parse_range(v, total))
    {
        Some(Range::Bytes(start, end)) => Some((start, end)),
        Some(Range::Unsatisfiable) => {
            let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            if let Ok(v) = HeaderValue::from_str(&format!("bytes */{total}")) {
                res.headers_mut().insert(header::CONTENT_RANGE, v);
            }
            return res;
        }
        Some(Range::Ignore) | None => None,
    };
    let (start, len) = range.map(|(s, e)| (s, e - s + 1)).unwrap_or((0, total));
    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let transfer = TransferGuard::new(&state);
    let stream =
        tokio_util::io::ReaderStream::with_capacity(file.take(len), 512 * 1024).map(move |chunk| {
            let _held_until_the_stream_ends = &transfer;
            chunk
        });
    let body = Body::from_stream(stream);

    let inline = q.get("inline").map(|v| v == "true").unwrap_or(false);
    let mut builder = Response::builder()
        .status(if range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        })
        .header(header::CONTENT_LENGTH, len)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, &etag)
        .header(header::CACHE_CONTROL, "private, no-cache")
        .header("x-content-type-options", "nosniff");
    if let Some((start, end)) = range {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }

    builder = match (inline, safe_inline_mime(&name)) {
        (true, Some(mime)) => builder
            .header(header::CONTENT_TYPE, mime)
            .header("content-security-policy", "default-src 'none'; sandbox"),
        // Everything else (HTML, SVG, ...) is always a download
        _ => builder
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(
                header::CONTENT_DISPOSITION,
                format!(
                    "attachment; filename*=UTF-8''{}",
                    encode_uri_component(&name)
                ),
            ),
    };
    builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn delete_file(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
    Path(filename): Path<String>,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let name = sanitize_filename(&filename);
    if name.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid filename");
    }
    let Some(dir) = room_dir(&state, &room_id) else {
        return err(StatusCode::NOT_FOUND, "File not found");
    };
    let path = dir.join(&name);
    if !tokio::fs::metadata(&path)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false)
    {
        return err(StatusCode::NOT_FOUND, "File not found");
    }
    match tokio::fs::remove_file(&path).await {
        Ok(()) => {
            state.broadcast(&room_id, "file_deleted", json!({ "name": name }));
            json_resp(
                StatusCode::OK,
                json!({ "success": true, "message": format!("Deleted {name}") }),
            )
        }
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "Failed to delete file"),
    }
}

/// Opens the room folder on this PC; with `?file=name`, also selects that file.
async fn open_folder(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    if state.config.public_mode || !is_direct_localhost(&state.config, &headers, peer) {
        return err(
            StatusCode::FORBIDDEN,
            "Folder opening is only permitted on the local host PC",
        );
    }
    let Some(dir) = room_dir(&state, &room_id) else {
        return err(StatusCode::NOT_FOUND, "Room not found");
    };
    // Rebuilding from components turns any '/' into '\\' on Windows, which Explorer needs
    let dir: std::path::PathBuf = dir.components().collect();
    let file = q
        .get("file")
        .map(|f| sanitize_filename(f))
        .filter(|f| !f.is_empty())
        .map(|f| dir.join(f))
        .filter(|p| p.is_file());
    match open_in_file_manager(&dir, file.as_deref()) {
        Ok(()) => json_resp(StatusCode::OK, json!({ "success": true })),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "Failed to open folder"),
    }
}

#[cfg(windows)]
fn open_in_file_manager(
    dir: &std::path::Path,
    file: Option<&std::path::Path>,
) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("explorer");
    match file {
        // Explorer parses its own command line, so the quotes must be exactly here
        Some(f) => cmd.raw_arg(format!("/select,\"{}\"", f.display())),
        None => cmd.arg(dir),
    };
    cmd.spawn().map(|_| ())
}

#[cfg(not(windows))]
fn open_in_file_manager(
    dir: &std::path::Path,
    file: Option<&std::path::Path>,
) -> std::io::Result<()> {
    let mut cmd = std::process::Command::new(if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    });
    match file {
        Some(f) if cfg!(target_os = "macos") => cmd.arg("-R").arg(f),
        _ => cmd.arg(dir),
    };
    cmd.spawn().map(|_| ())
}

// ---------- clipboard ----------

async fn clipboard_list(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let items = state
        .rooms
        .lock()
        .unwrap()
        .get(&room_id)
        .map(|r| r.clipboard.clone())
        .unwrap_or_default();
    json_resp(StatusCode::OK, json!({ "clipboard": items }))
}

async fn clipboard_add(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
    body: Bytes,
) -> Response {
    let body = match parse_json(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let room_id = match require_auth(&state, &headers, peer, &q, value_str(body.get("roomId"))) {
        Ok(id) => id,
        Err(r) => return r,
    };
    let text = match body.get("text").and_then(|t| t.as_str()) {
        Some(t) if !t.trim().is_empty() => truncate(t, 20_000),
        _ => return err(StatusCode::BAD_REQUEST, "Text content is required"),
    };
    let sender = body
        .get("sender")
        .and_then(|s| s.as_str())
        .map(|s| truncate(s, 40))
        .unwrap_or_else(|| "Unknown Device".into());
    let item = state
        .rooms
        .lock()
        .unwrap()
        .add_clipboard_item(&room_id, &text, &sender);
    match item {
        Some(item) => {
            state.broadcast(&room_id, "clipboard_update", json!({ "item": item }));
            json_resp(StatusCode::OK, json!({ "success": true, "item": item }))
        }
        None => err(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"),
    }
}

async fn clipboard_delete(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
    Path(id): Path<String>,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let deleted = state
        .rooms
        .lock()
        .unwrap()
        .delete_clipboard_item(&room_id, &id);
    if deleted {
        state.broadcast(&room_id, "clipboard_item_deleted", json!({ "id": id }));
        json_resp(
            StatusCode::OK,
            json!({ "success": true, "message": "Clipboard item deleted" }),
        )
    } else {
        err(StatusCode::NOT_FOUND, "Clipboard item not found")
    }
}

async fn clipboard_clear(
    State(state): State<SharedState>,
    ConnectInfo(peer): Peer,
    headers: HeaderMap,
    Query(q): Q,
) -> Response {
    let room_id = match require_auth(&state, &headers, peer, &q, None) {
        Ok(id) => id,
        Err(r) => return r,
    };
    state.rooms.lock().unwrap().clear_clipboard(&room_id);
    state.broadcast(&room_id, "clipboard_cleared", json!({}));
    json_resp(
        StatusCode::OK,
        json!({ "success": true, "message": "All clipboard items cleared" }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(v: &str, total: u64) -> Option<(u64, u64)> {
        match parse_range(v, total) {
            Range::Bytes(a, b) => Some((a, b)),
            _ => None,
        }
    }

    #[test]
    fn ranges() {
        assert_eq!(range("bytes=0-1", 10), Some((0, 1)));
        assert_eq!(range("bytes=4-", 10), Some((4, 9)));
        assert_eq!(range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(range("bytes=-30", 10), Some((0, 9)));
        assert_eq!(range("bytes=5-500", 10), Some((5, 9)));
        assert!(matches!(parse_range("bytes=10-", 10), Range::Unsatisfiable));
        assert!(matches!(parse_range("bytes=0-", 0), Range::Unsatisfiable));
        assert!(matches!(parse_range("bytes=0-1,4-5", 10), Range::Ignore));
        assert!(matches!(parse_range("bytes=5-2", 10), Range::Ignore));
        assert!(matches!(parse_range("lines=1-2", 10), Range::Ignore));
    }
}

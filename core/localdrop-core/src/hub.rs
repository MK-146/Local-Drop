//! WebSocket connections: origin check, auth, presence, keep-alive.
//! Behaviour follows protocol/websocket.md.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use axum::http::HeaderMap;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc::{channel, Sender};
use tokio::sync::Notify;

use crate::rooms::DEFAULT_ROOM_ID;
use crate::security::{
    check_pin, client_ip, is_direct_localhost, parse_cookies, verify_session, PinCheck,
};
use crate::{Config, SharedState};

/// Messages waiting for one device. A device this far behind is disconnected instead of
/// growing memory; its app reconnects and reloads the lists.
const QUEUE: usize = 256;

pub struct WsClient {
    pub room_id: Option<String>,
    pub authorized: bool,
    pub default_name: String,
    pub default_type: String,
    tx: Sender<Message>,
    overflow: Arc<Notify>,
}

impl WsClient {
    pub fn send_text(&self, text: String) {
        if self.tx.try_send(Message::Text(text.into())).is_err() {
            self.overflow.notify_one();
        }
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Browsers always send Origin; it must match this host (or an allowed origin).
/// Clients without Origin (apps, CLI) are allowed.
pub fn is_allowed_origin(config: &Config, headers: &HeaderMap) -> bool {
    let Some(origin) = header_str(headers, "origin") else {
        return true;
    };
    let Some((scheme, rest)) = origin.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let origin_host = rest.split('/').next().unwrap_or("").to_lowercase();
    if origin_host.is_empty() {
        return false;
    }
    let origin_full = format!("{}://{}", scheme.to_lowercase(), origin_host);
    if config.allowed_origins.contains(&origin_full) {
        return true;
    }

    let mut allowed: Vec<String> = Vec::new();
    if let Some(h) = header_str(headers, "host") {
        allowed.push(h.to_lowercase());
    }
    if config.trust_proxy > 0 {
        if let Some(fh) = header_str(headers, "x-forwarded-host") {
            let first = fh.split(',').next().unwrap_or("").trim().to_lowercase();
            if !first.is_empty() {
                allowed.push(first);
            }
        }
    }
    if let Some(url) = &config.public_url {
        if let Some((_, rest)) = url.split_once("://") {
            allowed.push(rest.split('/').next().unwrap_or("").to_lowercase());
        }
    }
    allowed.contains(&origin_host)
}

pub fn detect_device(ua: &str) -> (&'static str, &'static str) {
    let has = |needle: &str| ua.to_lowercase().contains(&needle.to_lowercase());
    if has("Android") {
        ("Android Phone", "phone")
    } else if has("iPhone") || has("iPad") || has("iPod") {
        ("iPhone / iPad", "phone")
    } else if has("Windows") {
        ("Windows PC", "desktop")
    } else if has("Macintosh") || has("Mac OS") {
        ("Mac", "desktop")
    } else if has("Linux") {
        ("Linux PC", "desktop")
    } else {
        ("Browser Device", "other")
    }
}

fn value_to_string(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn direct(event: &str, data: Option<Value>) -> Message {
    let msg = match data {
        Some(d) => json!({ "event": event, "data": d }),
        None => json!({ "event": event }),
    };
    Message::Text(msg.to_string().into())
}

/// Runs one WebSocket connection until it closes.
pub async fn handle_socket(
    state: SharedState,
    socket: WebSocket,
    peer: SocketAddr,
    headers: HeaderMap,
    requested_room: Option<String>,
) {
    let client_id = uuid::Uuid::new_v4().to_string();
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = channel::<Message>(QUEUE);
    let overflow = Arc::new(Notify::new());

    let (default_name, default_type) =
        detect_device(header_str(&headers, "user-agent").unwrap_or(""));
    state.clients.lock().unwrap().insert(
        client_id.clone(),
        WsClient {
            room_id: None,
            authorized: false,
            default_name: default_name.to_string(),
            default_type: default_type.to_string(),
            tx: tx.clone(),
            overflow: overflow.clone(),
        },
    );

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    let config = &state.config;
    let cookies = parse_cookies(&headers);
    let cookie_payload =
        || verify_session(&config.session_secret, cookies.get(&config.cookie_name));

    // Auto-auth on connect: cookie (matching ?room= if given), else localhost trust
    if let Some(p) = cookie_payload() {
        let ok = {
            let rooms = state.rooms.lock().unwrap();
            rooms
                .get(&p.room_id)
                .map(|r| r.session_version == p.v)
                .unwrap_or(false)
        } && requested_room
            .as_deref()
            .map(|r| r == p.room_id)
            .unwrap_or(true);
        if ok {
            state.authorize_socket(&client_id, &p.room_id, default_name, default_type);
        }
    } else if is_direct_localhost(config, &headers, peer) {
        let target = requested_room
            .clone()
            .or_else(|| (!config.public_mode).then(|| DEFAULT_ROOM_ID.to_string()));
        if let Some(target) = target {
            if state.rooms.lock().unwrap().get(&target).is_some() {
                state.authorize_socket(&client_id, &target, default_name, default_type);
            }
        }
    }

    let mut heartbeat = tokio::time::interval(Duration::from_secs(30));
    heartbeat.tick().await;
    let mut alive = true;

    loop {
        tokio::select! {
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    handle_text(&state, &client_id, &tx, &headers, peer, &cookie_payload, text.as_str());
                }
                Some(Ok(Message::Pong(_))) => alive = true,
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
            _ = overflow.notified() => break,
            _ = heartbeat.tick() => {
                if !alive {
                    break;
                }
                alive = false;
                let _ = tx.try_send(Message::Ping(Default::default()));
            }
        }
    }

    // Cleanup
    let room = state
        .clients
        .lock()
        .unwrap()
        .remove(&client_id)
        .and_then(|c| c.room_id);
    if let Some(room_id) = room {
        state
            .rooms
            .lock()
            .unwrap()
            .remove_device(&room_id, &client_id);
        state.sync_presence(&room_id);
    }
    drop(tx);
    writer.abort();
}

fn handle_text(
    state: &SharedState,
    client_id: &str,
    tx: &Sender<Message>,
    headers: &HeaderMap,
    peer: SocketAddr,
    cookie_payload: &dyn Fn() -> Option<crate::security::SessionPayload>,
    text: &str,
) {
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let event = parsed.get("event").and_then(|e| e.as_str()).unwrap_or("");
    let empty = json!({});
    let data = parsed
        .get("data")
        .filter(|d| d.is_object())
        .unwrap_or(&empty);
    let config = &state.config;

    match event {
        "auth" => {
            let target = value_to_string(data.get("roomId"))
                .filter(|s| !s.is_empty())
                .or_else(|| (!config.public_mode).then(|| DEFAULT_ROOM_ID.to_string()))
                .unwrap_or_default();
            let pin = value_to_string(data.get("pin")).unwrap_or_default();
            let (default_name, default_type) = {
                let clients = state.clients.lock().unwrap();
                clients
                    .get(client_id)
                    .map(|c| (c.default_name.clone(), c.default_type.clone()))
                    .unwrap_or_default()
            };
            let device_name = value_to_string(data.get("deviceName"))
                .filter(|s| !s.is_empty())
                .unwrap_or(default_name);
            let device_type = value_to_string(data.get("deviceType"))
                .filter(|s| !s.is_empty())
                .unwrap_or(default_type);

            let room = {
                let rooms = state.rooms.lock().unwrap();
                rooms
                    .get(&target)
                    .map(|r| (r.id.clone(), r.pin.clone(), r.session_version))
            };

            let cookie_ok = match (&room, cookie_payload()) {
                (Some((id, _, version)), Some(p)) => p.room_id == *id && p.v == *version,
                _ => false,
            };
            let local_ok = room.is_some() && is_direct_localhost(config, headers, peer);

            // A PIN here shares the HTTP brute-force counter; no PIN = not a guess
            let mut pin_ok = false;
            if !cookie_ok && !local_ok && !pin.is_empty() {
                let ip = client_ip(config, headers, peer);
                match check_pin(
                    &state.pin_limiter,
                    &ip,
                    room.as_ref().map(|r| (r.0.as_str(), r.1.as_str())),
                    &target,
                    &pin,
                ) {
                    PinCheck::Ok => pin_ok = true,
                    PinCheck::Wrong => {}
                    PinCheck::Limited { retry_after_sec } => {
                        let _ = tx.try_send(direct(
                            "auth_failed",
                            Some(json!({
                                "error": format!("Too many incorrect attempts. Try again in {retry_after_sec}s."),
                                "rateLimited": true,
                                "retryAfterSec": retry_after_sec
                            })),
                        ));
                        return;
                    }
                }
            }

            match room {
                Some((room_id, _, _)) if cookie_ok || pin_ok || local_ok => {
                    state.authorize_socket(client_id, &room_id, &device_name, &device_type);
                    let _ = tx.try_send(direct("auth_success", Some(json!({ "roomId": room_id }))));
                }
                _ => {
                    let _ = tx.try_send(direct(
                        "auth_failed",
                        Some(json!({ "error": "Invalid room or PIN" })),
                    ));
                }
            }
        }
        "set_device" => {
            let (authorized, room_id, default_name, default_type) = {
                let clients = state.clients.lock().unwrap();
                match clients.get(client_id) {
                    Some(c) => (
                        c.authorized,
                        c.room_id.clone(),
                        c.default_name.clone(),
                        c.default_type.clone(),
                    ),
                    None => return,
                }
            };
            if let (true, Some(room_id)) = (authorized, room_id) {
                let name = value_to_string(data.get("deviceName"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_name);
                let kind = value_to_string(data.get("deviceType"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_type);
                state
                    .rooms
                    .lock()
                    .unwrap()
                    .set_device(&room_id, client_id, &name, &kind);
                state.sync_presence(&room_id);
            }
        }
        "ping" => {
            let _ = tx.try_send(direct("pong", None));
        }
        _ => {}
    }
}

//! LocalDrop core: the HTTP + WebSocket server shared by every LocalDrop app.
//!
//! Behaviour is defined by `protocol/` in the repo and checked by `tests/contract/`.
//! Embed it with [`build`] + [`serve`], or run the `localdrop-server` binary.

pub mod config;
pub mod hub;
pub mod net;
pub mod rooms;
pub mod routes;
pub mod security;
pub mod state_file;
pub mod storage;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use serde_json::{json, Value};
use tokio::net::TcpListener;

pub use config::Config;
use hub::WsClient;
use rooms::RoomManager;
use security::{now_ms, RateLimiter};

/// Protocol version this crate implements (see protocol/README.md).
pub const PROTOCOL_VERSION: &str = "1.1";

pub struct AppState {
    pub config: Config,
    pub rooms: Mutex<RoomManager>,
    pub pin_limiter: RateLimiter,
    pub create_limiter: RateLimiter,
    /// Connected WebSockets by client id.
    pub clients: Mutex<HashMap<String, WsClient>>,
    /// Bytes currently being written by uploads (for the total storage quota).
    pub in_flight_bytes: AtomicU64,
    /// Uploads and downloads running right now (apps use it to stay awake and to warn on quit).
    pub active_transfers: AtomicUsize,
    pub started: Instant,
}

pub type SharedState = Arc<AppState>;

/// Counts one running transfer until dropped.
pub(crate) struct TransferGuard(SharedState);

impl TransferGuard {
    pub(crate) fn new(state: &SharedState) -> Self {
        state.active_transfers.fetch_add(1, Ordering::SeqCst);
        TransferGuard(state.clone())
    }
}

impl Drop for TransferGuard {
    fn drop(&mut self) {
        self.0.active_transfers.fetch_sub(1, Ordering::SeqCst);
    }
}

impl AppState {
    pub fn new(config: Config) -> std::io::Result<SharedState> {
        let rooms = RoomManager::new(&config)?;
        storage::remove_stale_parts(&config.received_dir);
        Ok(Arc::new(AppState {
            pin_limiter: RateLimiter::new(
                config.pin_rate_limit_max,
                config.pin_rate_limit_window_ms,
            ),
            create_limiter: RateLimiter::new(
                config.room_create_rate_limit_max,
                config.room_create_rate_limit_window_ms,
            ),
            rooms: Mutex::new(rooms),
            clients: Mutex::new(HashMap::new()),
            in_flight_bytes: AtomicU64::new(0),
            active_transfers: AtomicUsize::new(0),
            started: Instant::now(),
            config,
        }))
    }

    /// Send a room event to every authorized socket in the room.
    pub fn broadcast(&self, room_id: &str, event: &str, data: Value) {
        let payload = json!({ "event": event, "data": data, "timestamp": now_ms() }).to_string();
        let clients = self.clients.lock().unwrap();
        for c in clients.values() {
            if c.authorized && c.room_id.as_deref() == Some(room_id) {
                c.send_text(payload.clone());
            }
        }
    }

    /// Tell everyone in the room who is connected.
    pub fn sync_presence(&self, room_id: &str) {
        let devices = {
            let rooms = self.rooms.lock().unwrap();
            if rooms.get(room_id).is_none() {
                return;
            }
            rooms.devices(room_id)
        };
        let count = devices.len();
        self.broadcast(
            room_id,
            "room_devices",
            json!({ "count": count, "devices": devices }),
        );
        self.broadcast(room_id, "client_count", json!({ "count": count }));
    }

    /// After a PIN change: de-authorize every socket in the room and tell it.
    pub fn kick_room_clients(&self, room_id: &str) {
        let kicked: Vec<String> = {
            let mut clients = self.clients.lock().unwrap();
            clients
                .iter_mut()
                .filter(|(_, c)| c.authorized && c.room_id.as_deref() == Some(room_id))
                .map(|(id, c)| {
                    c.authorized = false;
                    c.send_text(
                        json!({ "event": "pin_changed", "data": { "roomId": room_id } })
                            .to_string(),
                    );
                    id.clone()
                })
                .collect()
        };
        let mut rooms = self.rooms.lock().unwrap();
        for id in kicked {
            rooms.remove_device(room_id, &id);
        }
    }

    /// Authorize a socket for a room (moving it out of its previous room if needed).
    pub fn authorize_socket(
        &self,
        client_id: &str,
        room_id: &str,
        device_name: &str,
        device_type: &str,
    ) {
        let previous = {
            let mut clients = self.clients.lock().unwrap();
            let Some(c) = clients.get_mut(client_id) else {
                return;
            };
            let prev = c.room_id.clone().filter(|r| r != room_id);
            c.authorized = true;
            c.room_id = Some(room_id.to_string());
            prev
        };
        if let Some(old) = previous {
            self.rooms.lock().unwrap().remove_device(&old, client_id);
            self.sync_presence(&old);
        }
        self.rooms
            .lock()
            .unwrap()
            .set_device(room_id, client_id, device_name, device_type);
        self.sync_presence(room_id);
    }

    /// One pass of background cleanup: rate-limit buckets, expired files, idle rooms.
    pub fn cleanup_once(&self) {
        self.pin_limiter.prune();
        self.create_limiter.prune();
        let now = now_ms();

        let targets: Vec<(String, std::path::PathBuf)> = self
            .rooms
            .lock()
            .unwrap()
            .rooms
            .values()
            .map(|r| (r.id.clone(), r.dir.clone()))
            .collect();

        if self.config.file_ttl_ms > 0 {
            for (room_id, dir) in &targets {
                for name in storage::delete_expired_files(dir, self.config.file_ttl_ms, now) {
                    self.broadcast(room_id, "file_deleted", json!({ "name": name }));
                }
            }
        }

        if self.config.room_idle_ttl_ms > 0 {
            let mut rooms = self.rooms.lock().unwrap();
            let idle: Vec<String> = rooms
                .rooms
                .values()
                .filter(|r| {
                    !r.is_default
                        && r.devices.is_empty()
                        && now.saturating_sub(r.last_activity_at) > self.config.room_idle_ttl_ms
                })
                .map(|r| r.id.clone())
                .collect();
            for id in idle {
                rooms.delete_room(&id);
            }
        }
    }
}

/// Build the router and shared state. Starts the background cleanup task
/// (needs a running Tokio runtime).
pub fn build(config: Config) -> std::io::Result<(Router, SharedState)> {
    let state = AppState::new(config)?;
    let cleanup_state = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        tick.tick().await;
        loop {
            tick.tick().await;
            cleanup_state.cleanup_once();
        }
    });
    Ok((routes::router(state.clone()), state))
}

/// Serve until the listener fails or the future is dropped.
pub async fn serve(listener: TcpListener, app: Router) -> std::io::Result<()> {
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
}

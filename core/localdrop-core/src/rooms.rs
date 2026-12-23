//! Rooms, their clipboard and connected devices. Held in memory.

use std::collections::HashMap;
use std::path::PathBuf;

use rand::Rng;
use serde::Serialize;

use crate::config::Config;
use crate::security::{is_valid_room_id, now_ms};

pub const DEFAULT_ROOM_ID: &str = "main";
/// Readable alphabet: no 0/O, 1/l/I.
const ROOM_CHARS: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
const CLIPBOARD_MAX_ITEMS: usize = 50;

pub fn generate_pin() -> String {
    rand::rngs::OsRng.gen_range(100_000..1_000_000).to_string()
}

fn generate_room_id() -> String {
    let mut rng = rand::rngs::OsRng;
    (0..6)
        .map(|_| ROOM_CHARS[rng.gen_range(0..ROOM_CHARS.len())] as char)
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct ClipboardItem {
    pub id: String,
    pub text: String,
    pub sender: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "joinedAt")]
    pub joined_at: u64,
}

#[derive(Debug, Clone)]
pub struct Room {
    pub id: String,
    pub name: String,
    pub pin: String,
    pub session_version: u64,
    pub dir: PathBuf,
    pub is_default: bool,
    pub created_at: u64,
    pub last_activity_at: u64,
    pub clipboard: Vec<ClipboardItem>,
    /// In join order.
    pub devices: Vec<Device>,
}

impl Room {
    pub fn touch(&mut self) {
        self.last_activity_at = now_ms();
    }
}

pub struct RoomManager {
    pub rooms: HashMap<String, Room>,
    received_dir: PathBuf,
    public_mode: bool,
    state_file: Option<PathBuf>,
    session_secret: Vec<u8>,
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

impl RoomManager {
    pub fn new(config: &Config) -> std::io::Result<Self> {
        std::fs::create_dir_all(&config.received_dir)?;
        let mut m = RoomManager {
            rooms: HashMap::new(),
            received_dir: config.received_dir.clone(),
            public_mode: config.public_mode,
            state_file: config.state_file.clone(),
            session_secret: config.session_secret.clone(),
        };
        if config.public_mode {
            // Rooms live in memory: files of rooms from before a restart can never be reached again
            let _ = std::fs::remove_dir_all(config.received_dir.join("_rooms"));
        } else {
            let pin = config.default_pin.clone().unwrap_or_else(generate_pin);
            m.create_room(
                Some(DEFAULT_ROOM_ID.into()),
                Some("Main Local Room".into()),
                Some(pin),
                true,
            )?;
            if let Some(main) = m.rooms.get_mut(DEFAULT_ROOM_ID) {
                main.session_version = config.session_version;
            }
            m.save_state();
        }
        Ok(m)
    }

    /// Remember the main room's PIN. Failing to save only costs re-pairing after a restart.
    fn save_state(&self) {
        let (Some(path), Some(main)) = (&self.state_file, self.rooms.get(DEFAULT_ROOM_ID)) else {
            return;
        };
        let saved = crate::state_file::Saved {
            pin: main.pin.clone(),
            secret: self.session_secret.clone(),
            session_version: main.session_version,
        };
        if let Err(e) = crate::state_file::save(path, &saved) {
            eprintln!("Could not save {}: {e}", path.display());
        }
    }

    pub fn room_dir(&self, room_id: &str) -> PathBuf {
        if room_id == DEFAULT_ROOM_ID && !self.public_mode {
            self.received_dir.clone()
        } else {
            self.received_dir.join("_rooms").join(room_id)
        }
    }

    pub fn create_room(
        &mut self,
        id: Option<String>,
        name: Option<String>,
        pin: Option<String>,
        is_default: bool,
    ) -> std::io::Result<&Room> {
        let id = match id {
            Some(id) => id,
            None => loop {
                let candidate = generate_room_id();
                if !self.rooms.contains_key(&candidate) && candidate != DEFAULT_ROOM_ID {
                    break candidate;
                }
            },
        };
        if !is_valid_room_id(&id) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Invalid room ID",
            ));
        }
        let dir = self.room_dir(&id);
        std::fs::create_dir_all(&dir)?;
        let now = now_ms();
        let room = Room {
            name: name
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| format!("Room {}", id.to_uppercase())),
            id: id.clone(),
            pin: pin.unwrap_or_else(generate_pin),
            session_version: 1,
            dir,
            is_default,
            created_at: now,
            last_activity_at: now,
            clipboard: Vec::new(),
            devices: Vec::new(),
        };
        self.rooms.insert(id.clone(), room);
        Ok(&self.rooms[&id])
    }

    pub fn get(&self, id: &str) -> Option<&Room> {
        if !is_valid_room_id(id) {
            return None;
        }
        self.rooms.get(id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Room> {
        if !is_valid_room_id(id) {
            return None;
        }
        self.rooms.get_mut(id)
    }

    /// New PIN, bumps session version (invalidates every existing cookie).
    pub fn regenerate_pin(&mut self, id: &str) -> Option<String> {
        let room = self.get_mut(id)?;
        room.pin = generate_pin();
        room.session_version += 1;
        room.touch();
        let pin = room.pin.clone();
        self.save_state();
        Some(pin)
    }

    pub fn add_clipboard_item(
        &mut self,
        id: &str,
        text: &str,
        sender: &str,
    ) -> Option<ClipboardItem> {
        let room = self.get_mut(id)?;
        let mut suffix = [0u8; 3];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut suffix);
        let item = ClipboardItem {
            id: format!(
                "clip_{}_{}",
                now_ms(),
                suffix
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            ),
            text: text.trim().to_string(),
            sender: if sender.is_empty() {
                "Unknown Device".into()
            } else {
                sender.to_string()
            },
            timestamp: now_ms(),
        };
        room.clipboard.insert(0, item.clone());
        room.clipboard.truncate(CLIPBOARD_MAX_ITEMS);
        room.touch();
        Some(item)
    }

    pub fn delete_clipboard_item(&mut self, id: &str, item_id: &str) -> bool {
        let Some(room) = self.get_mut(id) else {
            return false;
        };
        let before = room.clipboard.len();
        room.clipboard.retain(|i| i.id != item_id);
        room.touch();
        room.clipboard.len() < before
    }

    pub fn clear_clipboard(&mut self, id: &str) {
        if let Some(room) = self.get_mut(id) {
            room.clipboard.clear();
            room.touch();
        }
    }

    /// Add or update a device; keeps its place in the join order.
    pub fn set_device(&mut self, room_id: &str, client_id: &str, name: &str, kind: &str) {
        let Some(room) = self.get_mut(room_id) else {
            return;
        };
        let device = Device {
            id: client_id.to_string(),
            name: truncate_chars(if name.is_empty() { "Device" } else { name }, 40),
            kind: if kind.is_empty() {
                "other".into()
            } else {
                truncate_chars(kind, 20)
            },
            joined_at: now_ms(),
        };
        match room.devices.iter_mut().find(|d| d.id == client_id) {
            Some(existing) => *existing = device,
            None => room.devices.push(device),
        }
        room.touch();
    }

    pub fn remove_device(&mut self, room_id: &str, client_id: &str) {
        if let Some(room) = self.get_mut(room_id) {
            room.devices.retain(|d| d.id != client_id);
        }
    }

    pub fn devices(&self, room_id: &str) -> Vec<Device> {
        self.get(room_id)
            .map(|r| r.devices.clone())
            .unwrap_or_default()
    }

    /// Delete a non-default room and its folder.
    pub fn delete_room(&mut self, id: &str) -> bool {
        let Some(room) = self.rooms.get(id) else {
            return false;
        };
        if room.is_default {
            return false;
        }
        let room = self.rooms.remove(id).expect("checked above");
        if room.dir != self.received_dir {
            let _ = std::fs::remove_dir_all(&room.dir);
        }
        true
    }
}

pub fn truncate(s: &str, max: usize) -> String {
    truncate_chars(s, max)
}

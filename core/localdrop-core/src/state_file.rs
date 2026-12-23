//! Small JSON file that keeps the main room's PIN and session key across restarts,
//! so phones stay paired. Kept in the app's private data folder.

use std::io::Write;
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};

pub struct Saved {
    pub pin: String,
    pub secret: Vec<u8>,
    pub session_version: u64,
}

/// None when the file is missing or damaged (the server then starts fresh).
pub fn load(path: &Path) -> Option<Saved> {
    let v: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let pin = v.get("pin")?.as_str()?.to_string();
    let secret = STANDARD.decode(v.get("secret")?.as_str()?).ok()?;
    let session_version = v.get("sessionVersion")?.as_u64()?;
    (pin.len() >= 4 && secret.len() >= 16).then_some(Saved {
        pin,
        secret,
        session_version,
    })
}

/// Written to a temporary file first, so a crash never leaves half a file.
pub fn save(path: &Path, saved: &Saved) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut f = opts.open(&tmp)?;
    let body = json!({ "pin": saved.pin, "secret": STANDARD.encode(&saved.secret), "sessionVersion": saved.session_version });
    f.write_all(body.to_string().as_bytes())?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

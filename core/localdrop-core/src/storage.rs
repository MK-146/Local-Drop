//! Files on disk: listing, unique names, sizes, TTL cleanup helpers.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::rooms::Room;
use crate::security::{encode_uri_component, extension_lower, sanitize_filename};

/// Same output as legacy-node `formatBytes`: "0 B", "1.5 KB", "120.56 MB".
pub fn format_bytes(bytes: u64) -> String {
    if bytes == 0 {
        return "0 B".into();
    }
    const SIZES: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let i = ((bytes as f64).ln() / 1024f64.ln()).floor() as usize;
    let i = i.min(SIZES.len() - 1);
    let value = bytes as f64 / 1024f64.powi(i as i32);
    let mut s = format!("{value:.2}");
    if s.contains('.') {
        s = s.trim_end_matches('0').trim_end_matches('.').to_string();
    }
    format!("{s} {}", SIZES[i])
}

#[derive(Debug, Clone, Serialize)]
pub struct FileInfo {
    pub name: String,
    pub size: u64,
    #[serde(rename = "formattedSize")]
    pub formatted_size: String,
    #[serde(rename = "modifiedAt")]
    pub modified_at: u64,
    #[serde(rename = "isImage")]
    pub is_image: bool,
    #[serde(rename = "isVideo")]
    pub is_video: bool,
    #[serde(rename = "isAudio")]
    pub is_audio: bool,
    /// Present in list responses only.
    #[serde(rename = "isPdf", skip_serializing_if = "Option::is_none")]
    pub is_pdf: Option<bool>,
    pub url: String,
}

impl FileInfo {
    pub fn new(name: &str, size: u64, modified_at: u64, room_id: &str, with_pdf: bool) -> Self {
        let ext = extension_lower(name);
        let ext = ext.as_str();
        FileInfo {
            name: name.to_string(),
            size,
            formatted_size: format_bytes(size),
            modified_at,
            is_image: matches!(ext, "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp"),
            is_video: matches!(ext, "mp4" | "webm" | "mkv" | "mov" | "avi"),
            is_audio: matches!(ext, "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac"),
            is_pdf: with_pdf.then_some(ext == "pdf"),
            url: format!("/api/download/{}?room={}", encode_uri_component(name), encode_uri_component(room_id)),
        }
    }
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Files in a room folder, newest first. Skips hidden files and the `_rooms` folder.
pub fn list_room_files(room: &Room) -> Vec<FileInfo> {
    let Ok(entries) = fs::read_dir(&room.dir) else { return Vec::new() };
    let mut files: Vec<FileInfo> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "_rooms" {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some(FileInfo::new(&name, meta.len(), mtime_ms(&meta), &room.id, true))
        })
        .collect();
    files.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
    files
}

/// Total bytes under a folder (recursive), skipping hidden entries.
pub fn directory_size(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else { return 0 };
    entries
        .filter_map(|e| e.ok())
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => directory_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// Create a new file with a unique name: "name.ext", then "name (1).ext", ...
/// Uses create-new so two uploads with the same name can never overwrite each other.
pub fn create_unique_file(dir: &Path, original: &str) -> io::Result<(String, PathBuf, fs::File)> {
    let safe = {
        let s = sanitize_filename(original);
        if s.is_empty() { format!("file_{}", crate::security::now_ms()) } else { s }
    };
    let path = Path::new(&safe);
    let ext = path.extension().and_then(|e| e.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    let stem = if ext.is_empty() { safe.clone() } else { safe[..safe.len() - ext.len()].to_string() };

    let mut counter = 0u32;
    loop {
        let candidate = if counter == 0 { safe.clone() } else { format!("{stem} ({counter}){ext}") };
        let full = dir.join(&candidate);
        match fs::OpenOptions::new().write(true).create_new(true).open(&full) {
            Ok(f) => return Ok((candidate, full, f)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => counter += 1,
            Err(e) => return Err(e),
        }
        if counter > 100_000 {
            return Err(io::Error::other("could not find a free file name"));
        }
    }
}

/// Delete files older than `ttl_ms` in a room folder. Returns deleted names.
pub fn delete_expired_files(dir: &Path, ttl_ms: u64, now_ms: u64) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut deleted = Vec::new();
    for e in entries.filter_map(|e| e.ok()) {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "_rooms" {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if meta.is_file() && now_ms.saturating_sub(mtime_ms(&meta)) > ttl_ms && fs::remove_file(e.path()).is_ok() {
            deleted.push(name);
        }
    }
    deleted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_format_like_js() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(1023), "1023 B");
        assert_eq!(format_bytes(1536), "1.5 KB");
        assert_eq!(format_bytes(1024 * 1024), "1 MB");
        assert_eq!(format_bytes(123_456), "120.56 KB");
    }
}

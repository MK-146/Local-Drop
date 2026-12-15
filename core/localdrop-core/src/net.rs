//! Local network addresses and QR codes (fully offline).

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use qrcode::{Color, QrCode};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct NetAddress {
    pub interface: String,
    pub ip: String,
    #[serde(rename = "isPreferred")]
    pub is_preferred: bool,
}

/// Non-internal IPv4 addresses, Wi-Fi / hotspot / Ethernet first.
pub fn network_addresses() -> Vec<NetAddress> {
    let mut out: Vec<NetAddress> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.ip() {
            std::net::IpAddr::V4(v4) => {
                let lname = i.name.to_lowercase();
                let preferred = ["wi-fi", "wireless", "wlan", "hotspot", "ethernet"].iter().any(|k| lname.contains(k));
                Some(NetAddress { interface: i.name.clone(), ip: v4.to_string(), is_preferred: preferred })
            }
            _ => None,
        })
        .collect();
    out.sort_by_key(|a| !a.is_preferred); // stable: preferred first
    out
}

pub fn hostname() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

fn qr_matrix(content: &str) -> Option<(usize, Vec<bool>)> {
    let code = QrCode::new(content.as_bytes()).ok()?;
    let width = code.width();
    let dark = code.to_colors().into_iter().map(|c| c == Color::Dark).collect();
    Some((width, dark))
}

/// QR code as a `data:image/png;base64,...` URL. Dark #0f172a on white, 2-module margin, about 280 px.
pub fn qr_data_url(content: &str) -> Option<String> {
    const MARGIN: usize = 2;
    const TARGET: usize = 280;
    let (width, dark) = qr_matrix(content)?;
    let modules = width + 2 * MARGIN;
    let scale = (TARGET / modules).max(1);
    let size = modules * scale;

    let mut pixels = vec![0u8; size * size];
    for y in 0..size {
        for x in 0..size {
            let (mx, my) = (x / scale, y / scale);
            let is_dark = mx >= MARGIN && my >= MARGIN && mx < MARGIN + width && my < MARGIN + width
                && dark[(my - MARGIN) * width + (mx - MARGIN)];
            pixels[y * size + x] = if is_dark { 1 } else { 0 };
        }
    }

    let mut png_bytes = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut png_bytes, size as u32, size as u32);
        enc.set_color(png::ColorType::Indexed);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_palette(vec![0xff, 0xff, 0xff, 0x0f, 0x17, 0x2a]);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(&pixels).ok()?;
    }
    Some(format!("data:image/png;base64,{}", STANDARD.encode(png_bytes)))
}

/// QR code as text for a terminal (two rows per character).
pub fn qr_terminal(content: &str) -> Option<String> {
    let (width, dark) = qr_matrix(content)?;
    let at = |x: isize, y: isize| -> bool {
        x >= 0 && y >= 0 && (x as usize) < width && (y as usize) < width && dark[y as usize * width + x as usize]
    };
    let mut out = String::new();
    let m = 2isize;
    let mut y = -m;
    while y < width as isize + m {
        for x in -m..width as isize + m {
            // Light background terminal-friendly: print light modules as blocks
            let top = !at(x, y);
            let bottom = !at(x, y + 1);
            out.push(match (top, bottom) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        out.push('\n');
        y += 2;
    }
    Some(out)
}

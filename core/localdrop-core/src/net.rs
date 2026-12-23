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

/// Adapters a phone on the same Wi-Fi cannot reach: virtual machines, containers, VPNs.
const VIRTUAL: [&str; 22] = [
    "vethernet",
    "virtualbox",
    "vmware",
    "vmnet",
    "docker",
    "wsl",
    "hyper-v",
    "tailscale",
    "zerotier",
    "wireguard",
    "openvpn",
    "vpn",
    "tap-",
    "tun",
    "utun",
    "veth",
    "virbr",
    "br-",
    "loopback",
    "bluetooth",
    "warp",
    "npcap",
];

/// Higher = more likely the address a phone can open.
fn score(name: &str, ip: std::net::Ipv4Addr, route_ip: Option<std::net::Ipv4Addr>) -> i32 {
    let name = name.to_lowercase();
    let o = ip.octets();
    let mut s = 0;
    if VIRTUAL.iter().any(|v| name.contains(v)) {
        s -= 100;
    }
    if o[0] == 192 && o[1] == 168 && o[2] == 56 {
        s -= 60; // VirtualBox host-only default, often named just "Ethernet 2"
    }
    if route_ip == Some(ip) {
        s += 40;
    }
    if [
        "wi-fi", "wifi", "wireless", "wlan", "wlp", "hotspot", "ethernet", "eth", "enp", "en0",
    ]
    .iter()
    .any(|k| name.contains(k))
    {
        s += 20;
    }
    if o[0] == 192 && o[1] == 168 && o[2] == 137 {
        s += 15; // Windows Mobile Hotspot
    }
    if ip.is_private() {
        s += 5;
    }
    s
}

/// The address this machine uses to reach other networks. Connecting a UDP socket sends nothing.
fn route_ip() -> Option<std::net::Ipv4Addr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("192.0.2.1:9").ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified() => Some(v4),
        _ => None,
    }
}

/// IPv4 addresses other devices might reach, best guess first.
pub fn network_addresses() -> Vec<NetAddress> {
    let route = route_ip();
    let mut found: Vec<(i32, NetAddress)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.ip() {
            // 169.254.x.x means the adapter has no network
            std::net::IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_link_local() => {
                let s = score(&i.name, v4, route);
                Some((
                    s,
                    NetAddress {
                        interface: i.name.clone(),
                        ip: v4.to_string(),
                        is_preferred: s > 0,
                    },
                ))
            }
            _ => None,
        })
        .collect();
    found.sort_by_key(|(s, _)| -s);
    found.into_iter().map(|(_, a)| a).collect()
}

pub fn hostname() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

fn qr_matrix(content: &str) -> Option<(usize, Vec<bool>)> {
    let code = QrCode::new(content.as_bytes()).ok()?;
    let width = code.width();
    let dark = code
        .to_colors()
        .into_iter()
        .map(|c| c == Color::Dark)
        .collect();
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
            let is_dark = mx >= MARGIN
                && my >= MARGIN
                && mx < MARGIN + width
                && my < MARGIN + width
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
    Some(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(png_bytes)
    ))
}

/// QR code as text for a terminal (two rows per character).
pub fn qr_terminal(content: &str) -> Option<String> {
    let (width, dark) = qr_matrix(content)?;
    let at = |x: isize, y: isize| -> bool {
        x >= 0
            && y >= 0
            && (x as usize) < width
            && (y as usize) < width
            && dark[y as usize * width + x as usize]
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_network_beats_virtual_ones() {
        let ip = |s: &str| s.parse::<std::net::Ipv4Addr>().unwrap();
        let wifi = score("Wi-Fi", ip("192.168.1.5"), Some(ip("192.168.1.5")));
        assert!(wifi > score("vEthernet (WSL)", ip("172.20.0.1"), None));
        assert!(wifi > score("Ethernet 2", ip("192.168.56.1"), None));
        // A full-tunnel VPN owns the default route, but phones are still on the Wi-Fi
        assert!(
            score("Wi-Fi", ip("192.168.1.5"), None)
                > score("WireGuard Tunnel", ip("10.8.0.2"), Some(ip("10.8.0.2")))
        );
        // Offline: only the PC's own hotspot
        assert!(score("Local Area Connection* 10", ip("192.168.137.1"), None) > 0);
    }
}

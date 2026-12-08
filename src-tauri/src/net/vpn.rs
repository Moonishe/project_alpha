//! Cross-platform active VPN interface detection (no external subprocesses).

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const VPN_CACHE_TTL: Duration = Duration::from_secs(3);

pub fn is_vpn_active() -> bool {
    static CACHE: OnceLock<Mutex<(Option<Instant>, bool)>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| Mutex::new((None, false)));
    let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if guard.0.is_some_and(|t| t.elapsed() < VPN_CACHE_TTL) {
        return guard.1;
    }
    let detected = detect_vpn_active();
    let changed = guard.0.is_some() && guard.1 != detected;
    *guard = (Some(Instant::now()), detected);
    drop(guard);
    if changed {
        crate::net::doh::clear_cache();
        crate::net::http_client::clear_client_cache();
        crate::net::webproxy::clear_client_cache();
    }
    detected
}

#[cfg(windows)]
fn detect_vpn_active() -> bool {
    use windows_sys::Win32::Foundation::ERROR_BUFFER_OVERFLOW;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
        GAA_FLAG_SKIP_UNICAST, GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::AF_UNSPEC;

    const IF_TYPE_PPP: u32 = 23;
    const IF_TYPE_PROP_VIRTUAL: u32 = 53;
    const IF_TYPE_TUNNEL: u32 = 131;

    let flags = GAA_FLAG_SKIP_UNICAST
        | GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_DNS_SERVER;
    let mut len: u32 = 16 * 1024;
    // Allocate as `Vec<u64>` so alignment matches `IP_ADAPTER_ADDRESSES_LH` (8 bytes).
    let mut buf: Vec<u64> = vec![0u64; (len as usize).div_ceil(8)];
    let mut rc = ERROR_BUFFER_OVERFLOW;
    for _ in 0..3 {
        let cap_bytes = buf.len() * 8;
        if (len as usize) > cap_bytes {
            buf.resize((len as usize).div_ceil(8), 0);
        }
        len = (buf.len() * 8) as u32;
        rc = unsafe {
            GetAdaptersAddresses(
                AF_UNSPEC as u32,
                flags,
                std::ptr::null_mut(),
                buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut len,
            )
        };
        if rc != ERROR_BUFFER_OVERFLOW {
            break;
        }
    }
    if rc != 0 {
        return false;
    }

    let mut ptr = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    while !ptr.is_null() {
        let adapter = unsafe { &*ptr };
        if adapter.OperStatus == IfOperStatusUp {
            let friendly = unsafe { wide_to_string(adapter.FriendlyName) }.to_ascii_lowercase();
            let desc = unsafe { wide_to_string(adapter.Description) }.to_ascii_lowercase();
            let matches_name = is_vpn_name(&friendly) || is_vpn_name(&desc);
            let is_tunnel = adapter.IfType == IF_TYPE_TUNNEL
                || (matches!(adapter.IfType, IF_TYPE_PPP | IF_TYPE_PROP_VIRTUAL) && matches_name);
            if (is_tunnel || matches_name)
                && !desc.contains("microsoft")
                && !desc.contains("teredo")
                && !desc.contains("6to4")
                && !desc.contains("ip-https")
            {
                return true;
            }
        }
        ptr = adapter.Next;
    }
    false
}

#[cfg(windows)]
unsafe fn wide_to_string(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while unsafe { *ptr.add(len) } != 0 && len < 512 {
        len += 1;
    }
    String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(ptr, len) })
}

#[cfg(not(windows))]
fn detect_vpn_active() -> bool {
    #[cfg(target_os = "linux")]
    if let Ok(entries) = std::fs::read_dir("/sys/class/net") {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if is_vpn_name(&name) || name.starts_with("tun") || name.starts_with("tap") || name.starts_with("wg") || name.starts_with("ppp") {
                let state = std::fs::read_to_string(entry.path().join("operstate")).unwrap_or_default();
                let carrier = std::fs::read_to_string(entry.path().join("carrier")).unwrap_or_default();
                if state.trim() == "up" || state.trim() == "unknown" || carrier.trim() == "1" {
                    return true;
                }
            }
        }
    }
    false
}

fn has_word_token(haystack: &str, token: &str) -> bool {
    haystack
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part == token)
}

pub(crate) fn is_vpn_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let exact_brand = [
        "wireguard",
        "wintun",
        "amnezia",
        "openvpn",
        "tap-windows",
        "tailscale",
        "zerotier",
        "mullvad",
        "proton",
        "clash",
        "nekoray",
        "sing-box",
        "v2ray",
        "xray",
        "outline",
        "cloudflare warp",
    ]
    .iter()
    .any(|needle| lower.contains(needle));
    exact_brand || has_word_token(&lower, "vpn") || has_word_token(&lower, "warp")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_common_vpn_adapter_names() {
        assert!(is_vpn_name("AmneziaWG Tunnel"));
        assert!(is_vpn_name("Wintun Userspace Tunnel"));
        assert!(is_vpn_name("WireGuard Tunnel"));
        assert!(is_vpn_name("Corporate VPN"));
        assert!(is_vpn_name("Cloudflare WARP"));
        assert!(!is_vpn_name("Realtek PCIe GbE Family Controller"));
        assert!(!is_vpn_name("MyVPNAdapter"));
        assert!(!is_vpn_name("WarpDrive Virtual NIC"));
        // Smoke check on host without panicking.
        let _ = is_vpn_active();
    }
}

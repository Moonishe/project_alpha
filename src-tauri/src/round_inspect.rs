//! Round video client detector: inspects only the first 16 KB and last 16 KB
//! of a cached `.mp4` video note (max 32 KB in RAM) to identify the recording
//! device/encoder without loading the full media file into memory.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::Serialize;

use crate::chats;
use crate::store::chats as cache;
use crate::tg::Telegram;

const SLICE_BYTES: usize = 16 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RoundVideoReport {
    pub platform: String,
    pub confidence: String,
    pub major_brand: Option<String>,
    pub encoder: Option<String>,
    pub file_name: String,
    pub file_size: i64,
    pub note: String,
}

pub async fn inspect_round_video(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
) -> Result<RoundVideoReport, String> {
    let cached = match crate::actions::handles_for_action(tg, slot).await {
        Ok(handles) => chats::with_db_async(&handles.db, move |conn| {
            cache::get_message_checked(conn, peer_id, message_id)
        })
        .await
        .ok()
        .flatten(),
        Err(_) => None,
    };

    let cached_name = cached
        .as_ref()
        .map(|m| m.file_name.clone())
        .unwrap_or_default();

    if let Some(local_path) = cached
        .and_then(|m| m.media_path)
        .filter(|p| !p.is_empty())
    {
        let local_name = cached_name.clone();
        let existing = tokio::task::spawn_blocking(move || {
            if is_unc_or_device_path(&local_path) {
                return None;
            }
            let path = Path::new(&local_path);
            let Ok(meta) = std::fs::symlink_metadata(path) else {
                return None;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                return None;
            }
            Some(inspect_cached_file_sync(path, local_name))
        })
        .await
        .map_err(|e| format!("inspect task failed: {e}"))?;
        if let Some(Ok(report)) = existing {
            return Ok(report);
        }
    }

    let path_str = chats::message_file(tg, slot, peer_id, message_id, |_| {})
        .await
        .map_err(|e| e.message)?;

    tokio::task::spawn_blocking(move || inspect_cached_file_sync(Path::new(&path_str), cached_name))
        .await
        .map_err(|e| format!("inspect task failed: {e}"))?
}

/// Inspects an already-cached round video file synchronously without triggering
/// Telegram downloads (`message_file`).
pub fn inspect_cached_file_sync(path: &Path, cached_name: String) -> Result<RoundVideoReport, String> {
    inspect_file(path, cached_name)
}

fn read_up_to(file: &mut std::fs::File, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut buf = Vec::with_capacity(max_bytes);
    let mut tmp = [0u8; 4096];
    while buf.len() < max_bytes {
        let want = (max_bytes - buf.len()).min(tmp.len());
        match file.read(&mut tmp[..want]) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("read failed: {e}")),
        }
    }
    Ok(buf)
}

fn open_regular_no_follow(path: &Path) -> Result<std::fs::File, String> {
    let raw = path.to_string_lossy();
    if is_unc_or_device_path(&raw) {
        return Err("network/device paths are not allowed".to_owned());
    }
    let sym_meta = std::fs::symlink_metadata(path).map_err(|e| format!("metadata failed: {e}"))?;
    if !sym_meta.file_type().is_file() {
        return Err("symlinks and non-regular files are not allowed".to_owned());
    }
    // Reject parent directory junctions/symlinks that resolve to UNC network shares.
    if let Ok(canon) = std::fs::canonicalize(path) {
        let canon_str = canon.to_string_lossy();
        if canon_str.starts_with(r"\\?\UNC\") || canon_str.starts_with("//") {
            return Err("network/device paths are not allowed".to_owned());
        }
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        const O_NOFOLLOW: i32 = 0x20000;
        opts.custom_flags(O_NOFOLLOW);
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        const O_NOFOLLOW: i32 = 0x0100;
        opts.custom_flags(O_NOFOLLOW);
    }

    let file = opts.open(path).map_err(|e| format!("open failed: {e}"))?;
    let opened_meta = file.metadata().map_err(|e| format!("metadata failed: {e}"))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if opened_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("symlinks and non-regular files are not allowed".to_owned());
        }
    }
    if !opened_meta.file_type().is_file() {
        return Err("symlinks and non-regular files are not allowed".to_owned());
    }
    Ok(file)
}

fn inspect_file(path: &Path, cached_name: String) -> Result<RoundVideoReport, String> {
    let mut file = open_regular_no_follow(path)?;
    let file_size_u64 = file
        .metadata()
        .map_err(|e| format!("metadata failed: {e}"))?
        .len();
    let file_size = i64::try_from(file_size_u64).unwrap_or(i64::MAX);

    let head_len = file_size_u64.min(SLICE_BYTES as u64) as usize;
    let head = if head_len > 0 {
        read_up_to(&mut file, head_len)?
    } else {
        Vec::new()
    };

    let tail = if file_size_u64 > SLICE_BYTES as u64 {
        let tail_start = file_size_u64.saturating_sub(SLICE_BYTES as u64);
        let tail_len = (file_size_u64 - tail_start) as usize;
        file.seek(SeekFrom::Start(tail_start))
            .map_err(|e| format!("seek tail failed: {e}"))?;
        read_up_to(&mut file, tail_len)?
    } else {
        Vec::new()
    };

    Ok(inspect_bytes(&head, &tail, cached_name, file_size))
}

pub fn inspect_bytes(head: &[u8], tail: &[u8], file_name: String, file_size: i64) -> RoundVideoReport {
    let major_brand = extract_major_brand(head);
    let encoder = find_encoder_string(head).or_else(|| find_encoder_string(tail));

    if let Some((device, model)) = find_device_model(head).or_else(|| find_device_model(tail)) {
        return RoundVideoReport {
            platform: device.to_owned(),
            confidence: "high".to_owned(),
            major_brand,
            encoder,
            file_name,
            file_size,
            note: format!("Модель из метаданных видео: {model}"),
        };
    }

    if let Some(ref enc) = encoder {
        let lower = enc.to_ascii_lowercase();
        let leading_ftyp = head.get(4..8) == Some(&b"ftyp"[..])
            && head.get(..4).is_some_and(|size| {
                let size = u32::from_be_bytes([size[0], size[1], size[2], size[3]]);
                size >= 16 && i64::from(size) <= file_size
            });
        if leading_ftyp && major_brand.is_some()
            && (lower.starts_with("core media") || lower.starts_with("apple "))
        {
            let note = format!("Matched Apple encoder signature ({enc})");
            return RoundVideoReport {
                platform: "iOS/macOS".to_owned(),
                confidence: "high".to_owned(),
                major_brand,
                encoder,
                file_name,
                file_size,
                note,
            };
        }
        if lower.contains("libstagefright") || lower.contains("c2.android") || lower.contains("mediacodec") {
            let note = format!("Matched Android MediaCodec signature ({enc})");
            return RoundVideoReport {
                platform: "Android".to_owned(),
                confidence: "high".to_owned(),
                major_brand,
                encoder,
                file_name,
                file_size,
                note,
            };
        }
        if lower.contains("lavf") || lower.contains("lavc") || lower.contains("ffmpeg") {
            let note = format!("Matched FFmpeg/Lavf encoder signature ({enc})");
            return RoundVideoReport {
                platform: "Desktop/FFmpeg".to_owned(),
                confidence: "high".to_owned(),
                major_brand,
                encoder,
                file_name,
                file_size,
                note,
            };
        }
    }

    if let Some(ref brand) = major_brand {
        if brand == "qt" {
            return RoundVideoReport {
                platform: "iOS/macOS".to_owned(),
                confidence: "medium".to_owned(),
                major_brand,
                encoder,
                file_name,
                file_size,
                note: "ISO BMFF major brand is QuickTime (qt)".to_owned(),
            };
        }
    }

    let lower_name = file_name.to_ascii_lowercase();
    if lower_name == "video.mp4" {
        RoundVideoReport {
            platform: "iOS/macOS".to_owned(),
            confidence: "low".to_owned(),
            major_brand,
            encoder,
            file_name,
            file_size,
            note: "Heuristic from filename (video.mp4)".to_owned(),
        }
    } else if lower_name.starts_with("round_") || lower_name.contains("desktop") {
        RoundVideoReport {
            platform: "Desktop/Custom".to_owned(),
            confidence: "low".to_owned(),
            major_brand,
            encoder,
            file_name,
            file_size,
            note: "Heuristic from desktop round filename".to_owned(),
        }
    } else if lower_name.is_empty() {
        RoundVideoReport {
            platform: "Android".to_owned(),
            confidence: "low".to_owned(),
            major_brand,
            encoder,
            file_name,
            file_size,
            note: "Heuristic from empty document filename".to_owned(),
        }
    } else {
        RoundVideoReport {
            platform: "Custom/Unknown".to_owned(),
            confidence: "low".to_owned(),
            major_brand,
            encoder,
            file_name,
            file_size,
            note: "No known encoder metadata found in header/trailer".to_owned(),
        }
    }
}

fn is_unc_or_device_path(raw: &str) -> bool {
    raw.starts_with(r"\\") || raw.starts_with("//")
}

fn extract_major_brand(head: &[u8]) -> Option<String> {
    if head.len() < 16 || &head[4..8] != b"ftyp" {
        return None;
    }
    let box_size = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    if box_size < 16 || (box_size as usize) > head.len() {
        return None;
    }
    let brand_bytes = head.get(8..12)?;
    let s: String = brand_bytes
        .iter()
        .filter(|&&b| b.is_ascii_graphic() || b == b' ')
        .map(|&b| b as char)
        .collect();
    let trimmed = s.trim().to_owned();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

// Parse only complete atoms inside the bounded read windows. A tail read can
// begin mid-atom, so locate meta first and validate its internal structure.
fn atoms(mut remaining: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    std::iter::from_fn(move || {
        let size = u32::from_be_bytes(remaining.get(..4)?.try_into().ok()?);
        let kind = remaining.get(4..8)?.try_into().ok()?;
        let (header, size) = if size == 1 {
            let size = u64::from_be_bytes(remaining.get(8..16)?.try_into().ok()?);
            (16, usize::try_from(size).ok()?)
        } else {
            (8, size as usize)
        };
        let payload = remaining.get(header..size)?;
        remaining = &remaining[size..];
        Some((kind, payload))
    })
}

fn apple_model_value(meta: &[u8]) -> Option<&str> {
    // QuickTime uses a plain meta atom; ISO MP4 can prefix the same children
    // with FullBox version and flags.
    for contents in [Some(meta), meta.strip_prefix(&[0; 4])].into_iter().flatten() {
        let child = |name| atoms(contents).find(|(kind, _)| *kind == name).map(|(_, body)| body);
        if child(*b"hdlr").and_then(|body| body.get(8..12)) != Some(&b"mdta"[..]) {
            continue;
        }
        let keys = child(*b"keys")?;
        let count = u32::from_be_bytes(keys.get(4..8)?.try_into().ok()?) as usize;
        let index = atoms(keys.get(8..)?)
            .take(count)
            .position(|(kind, key)| kind == *b"mdta" && key == b"com.apple.quicktime.model")?;
        let item_key = u32::try_from(index + 1).ok()?.to_be_bytes();
        let (_, item) = atoms(child(*b"ilst")?).find(|(kind, _)| *kind == item_key)?;
        return atoms(item).find_map(|(kind, body)| {
            if kind != *b"data" || body.get(..4) != Some(&[0, 0, 0, 1]) {
                return None;
            }
            let value = std::str::from_utf8(body.get(8..)?).ok()?.trim_matches(['\0', ' ']);
            (value.len() <= 96 && !value.chars().any(char::is_control)).then_some(value)
        });
    }
    None
}

fn find_device_model(bytes: &[u8]) -> Option<(&'static str, &str)> {
    for (offset, kind) in bytes.windows(4).enumerate().skip(4) {
        if kind != b"meta" {
            continue;
        }
        let Some((_, meta)) = atoms(&bytes[offset - 4..]).next() else { continue };
        let Some(model) = apple_model_value(meta) else { continue };
        let lower = model.to_ascii_lowercase();
        // Apple support lists newer notebooks under MacN,N identifiers.
        // https://support.apple.com/102869 and https://support.apple.com/108052
        match lower.as_str() {
            "mac14,2" | "mac14,15"
            | "mac15,12" | "mac15,13"
            | "mac16,12" | "mac16,13"
            | "mac17,3" | "mac17,4" => return Some(("MacBook Air", model)),
            "mac14,5" | "mac14,6" | "mac14,7" | "mac14,9" | "mac14,10"
            | "mac15,3" | "mac15,6" | "mac15,7" | "mac15,8" | "mac15,9" | "mac15,10" | "mac15,11"
            | "mac16,1" | "mac16,5" | "mac16,6" | "mac16,7" | "mac16,8"
            | "mac17,2" | "mac17,6" | "mac17,7" | "mac17,8" | "mac17,9"
            | "mac17,10" | "mac17,11" | "mac17,12" | "mac17,13"
            | "mac18,1" => return Some(("MacBook Pro", model)),
            _ => {}
        }
        let devices = [
            ("macbook pro", "MacBook Pro"), ("macbookpro", "MacBook Pro"),
            ("macbook air", "MacBook Air"), ("macbookair", "MacBook Air"),
            ("macbook", "MacBook"), ("ipad", "iPad"), ("iphone", "iPhone"), ("ipod", "iPod"),
            ("imac", "iMac"), ("mac mini", "Mac mini"), ("macmini", "Mac mini"),
            ("mac studio", "Mac Studio"), ("mac pro", "Mac Pro"), ("macpro", "Mac Pro"),
            ("mac", "Mac"), ("galaxy tab", "Android-планшет"),
            ("samsung galaxy tab", "Android-планшет"), ("pixel tablet", "Android-планшет"),
            ("android tablet", "Android-планшет"),
        ];
        if let Some((_, device)) = devices.into_iter().find(|(prefix, _)| {
            lower.strip_prefix(prefix).is_some_and(|rest| {
                rest.as_bytes().first().is_none_or(|b| b.is_ascii_digit() || matches!(b, b' ' | b'-' | b'('))
            })
        }) {
            return Some((device, model));
        }
    }
    None
}

fn find_encoder_string(bytes: &[u8]) -> Option<String> {
    const SIGNATURES: &[&[u8]] = &[
        b"Core Media",
        b"Apple VideoToolbox",
        b"Apple H.264",
        b"Apple HEVC",
        b"libstagefright",
        b"c2.android",
        b"MediaCodec",
        b"Lavf",
        b"Lavc",
        b"FFmpeg",
    ];
    for &sig in SIGNATURES {
        if let Some(idx) = bytes
            .windows(sig.len())
            .position(|w| w.eq_ignore_ascii_case(sig))
        {
            let slice = &bytes[idx..];
            let raw_end = slice
                .iter()
                .position(|&b| b.is_ascii_control())
                .unwrap_or(slice.len())
                .min(48);
            let decoded = String::from_utf8_lossy(&slice[..raw_end]);
            let end = decoded
                .find(|c: char| c.is_control())
                .unwrap_or(decoded.len());
            let matched = decoded[..end].trim().to_owned();
            if !matched.is_empty() {
                return Some(matched);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn atom(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        [
            &(8 + payload.len() as u32).to_be_bytes()[..],
            &kind[..],
            payload,
        ]
        .concat()
    }

    fn metadata_atom(key: &[u8], value: &[u8], full_box: bool) -> Vec<u8> {
        let keys = atom(b"keys", &[&[0, 0, 0, 0, 0, 0, 0, 2][..],
            &atom(b"mdta", b"com.apple.quicktime.software"), &atom(b"mdta", key)].concat());
        let data = atom(b"data", &[&[0, 0, 0, 1, 0, 0, 0, 0][..], value].concat());
        let items = atom(b"ilst", &atom(&2u32.to_be_bytes(), &data));
        let handler = atom(b"hdlr", b"\0\0\0\0\0\0\0\0mdta\0\0\0\0\0\0\0\0\0\0\0\0");
        let flags: &[u8] = if full_box { &[0; 4] } else { &[] };
        atom(b"meta", &[flags, &handler, &keys, &items].concat())
    }

    #[test]
    fn identifies_ipad_and_macbook_from_the_indexed_model_field() {
        let head = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isommp42";
        for (model, expected, full_box) in [
            ("iPad14,3", "iPad", false),
            ("MacBookPro18,1", "MacBook Pro", true),
            ("MacBook Air", "MacBook Air", false),
            ("Mac14,2", "MacBook Air", true),
            ("Mac14,7", "MacBook Pro", false),
            ("Mac16,13", "MacBook Air", false),
            ("Mac18,1", "MacBook Pro", true),
            ("Mac99,9", "Mac", true),
        ] {
            let tail = metadata_atom(b"com.apple.quicktime.model", model.as_bytes(), full_box);
            let report = inspect_bytes(head, &tail, "video.mp4".into(), 90_000);
            assert_eq!(report.platform, expected);
            assert!(report.note.contains(model));
        }
    }

    #[test]
    fn ignores_model_names_outside_the_model_field_or_in_truncated_metadata() {
        let head = b"\x00\x00\x00\x18ftypqt  \x00\x00\x00\x00qt  ";
        let comment = metadata_atom(b"com.apple.quicktime.comment", b"MacBookPro18,1", false);
        let model = metadata_atom(b"com.apple.quicktime.model", b"iPad14,3", true);
        for tail in [&comment[..], &model[..model.len() - 3], &b"MacBookPro18,1"[..]] {
            let report = inspect_bytes(head, tail, "video.mp4".into(), 90_000);
            assert_eq!(report.platform, "iOS/macOS");
        }
    }

    #[test]
    fn detects_ios_core_media() {
        let mut head = b"\x00\x00\x00\x18ftypqt  \x00\x00\x00\x00qt  ".to_vec();
        head.extend_from_slice(b"Core Media Video");
        let report = inspect_bytes(&head, &[], "video.mp4".into(), 12345);
        assert_eq!(report.platform, "iOS/macOS");
        assert_eq!(report.confidence, "high");
        assert_eq!(report.major_brand.as_deref(), Some("qt"));
    }

    #[test]
    fn detects_android_stagefright_in_tail() {
        let head = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00isommp42";
        let tail = b"udta\x00\x00\x00meta\x00libstagefright\x00";
        let report = inspect_bytes(head, tail, String::new(), 54321);
        assert_eq!(report.platform, "Android");
        assert_eq!(report.confidence, "high");
        assert_eq!(report.major_brand.as_deref(), Some("mp42"));
    }

    #[test]
    fn detects_desktop_lavf() {
        let head = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2Lavf60.3.100\x00";
        let report = inspect_bytes(head, &[], "round_123.mp4".into(), 999);
        assert_eq!(report.platform, "Desktop/FFmpeg");
        assert_eq!(report.confidence, "high");
    }

    #[test]
    fn falls_back_to_filename_heuristics() {
        let head = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00";
        assert_eq!(inspect_bytes(head, &[], "video.mp4".into(), 10).platform, "iOS/macOS");
        assert_eq!(inspect_bytes(head, &[], "".into(), 10).platform, "Android");
        assert_eq!(inspect_bytes(head, &[], "round_1.mp4".into(), 10).platform, "Desktop/Custom");
    }

    #[test]
    fn inspect_cached_file_sync_reads_local_file() {
        let dir = std::env::temp_dir().join(format!("project_alpha-round-inspect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.mp4");
        let mut bytes = b"\x00\x00\x00\x18ftypqt  \x00\x00\x00\x00qt  ".to_vec();
        bytes.extend_from_slice(b"Core Media Video");
        std::fs::write(&file, &bytes).unwrap();

        let report = inspect_cached_file_sync(&file, "video.mp4".into()).unwrap();
        assert_eq!(report.platform, "iOS/macOS");
        assert_eq!(report.confidence, "high");
        assert_eq!(report.file_name, "video.mp4");
        assert_eq!(report.file_size, bytes.len() as i64);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_encoder_string_handles_non_utf8_and_multibyte_at_limit() {
        // Place invalid/multibyte UTF-8 bytes straddling byte offset 48 after "Lavf".
        let mut head = b"\x00\x00\x00\x18ftypisom".to_vec();
        head.extend_from_slice(b"Lavf");
        head.extend_from_slice(&[b'x'; 43]); // 47 bytes so far
        head.extend_from_slice(&[0xFF, 0xFE, 0xF0, 0x9F, 0x98, 0x80]); // straddles 48
        let report = inspect_bytes(&head, &[], "round_utf8.mp4".into(), head.len() as i64);
        assert_eq!(report.platform, "Desktop/FFmpeg");
        assert_eq!(report.confidence, "high");
        assert!(report.encoder.as_deref().is_some_and(|e| e.starts_with("Lavf")));
    }

    #[test]
    fn stray_ftyp_marker_in_payload_does_not_spoof_quicktime_brand() {
        let mut head = vec![0u8; 64];
        head[20..28].copy_from_slice(b"ftypqt  ");
        let report = inspect_bytes(&head, &[], "spoof.mp4".into(), head.len() as i64);
        assert_eq!(report.major_brand, None);
        assert_ne!(report.platform, "iOS / Apple");
    }

    #[test]
    fn rejects_unc_paths_and_truncated_or_oversized_ftyp_boxes() {
        for unc in [r"\\192.0.2.1\share\round.mp4", "//192.0.2.1/share/round.mp4"] {
            assert!(is_unc_or_device_path(unc));
            let err = inspect_cached_file_sync(std::path::Path::new(unc), "round.mp4".into())
                .unwrap_err();
            assert_eq!(
                err, "network/device paths are not allowed",
                "UNC path must be rejected before fs open: {unc}"
            );
        }
        assert!(!is_unc_or_device_path(r"C:\Users\local\round.mp4"));

        // Truncated (<16 bytes) and oversized ftyp box (> head.len()) must never panic or report brand.
        let truncated = b"\x00\x00\x00\x14ftypisom";
        assert_eq!(
            inspect_bytes(truncated, &[], "trunc.mp4".into(), truncated.len() as i64).major_brand,
            None
        );
        let oversized = b"\x00\x00\x04\x00ftypisom\x00\x00\x00\x01isom";
        assert_eq!(
            inspect_bytes(oversized, &[], "over.mp4".into(), oversized.len() as i64).major_brand,
            None
        );
    }
}

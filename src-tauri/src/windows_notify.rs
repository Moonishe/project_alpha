//! Native Windows 10/11 WinRT Toast Notification engine for `project_alpha`.
//!
//! Designed specifically for a standalone portable `.exe` that stays alive in
//! the Windows system tray when the main window is minimized or closed:
//! - Registers a per-user HKCU AUMID (`Software\Classes\AppUserModelId\...`),
//!   a per-user Start Menu shortcut carrying `PKEY_AppUserModel_ID`, and
//!   `SetCurrentProcessExplicitAppUserModelID` at startup (no admin rights or
//!   NSIS installer required).
//! - Renders Windows 11 Adaptive Toast XML with circular sender/chat avatar
//!   (`appLogoOverride` + `hint-crop="circle"`), attribution footer, inline
//!   Quick Reply `<input>`, and «Ответить» / «Прочитать» / «Открыть» buttons.
//! - Runs all WinRT work on a dedicated MTA thread (`RoInitialize`) so Tokio
//!   workers and the UI STA are never polluted, and retains active
//!   `ToastNotification` instances in a bounded ring so live `Activated` /
//!   `Failed` callbacks fire reliably even with the main window destroyed.
//! - Automatically groups toasts per chat and clears stale Action Center
//!   entries on chat open, mark-read, Streamer Mode, or App Lock.

use std::path::PathBuf;

/// Command-line argument registered in `HKCU\Software\Classes\CLSID\{...}\LocalServer32`
/// so Windows Action Center can wake an exited `project_alpha` instance via COM activation.
pub const TOAST_ACTIVATED_ARG: &str = "--toast-activated";
pub(crate) const MAX_REPLY_CHARS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SlotReady {
    Ready,
    Denied,
    TimedOut,
}

/// Returns `true` when the process was launched by Windows COM SCM to handle a
/// desktop toast activation (`--toast-activated` or `-Embedding`).
pub fn is_toast_activation_launch<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    args.into_iter().any(|arg| {
        let a = arg.as_ref();
        a.eq_ignore_ascii_case(TOAST_ACTIVATED_ARG) || a.eq_ignore_ascii_case("-Embedding")
    })
}

/// Normalizes a Windows path for Registry / ShellLink registration, converting
/// verbatim UNC paths (`\\?\UNC\server\share`) back to `\\server\share` and
/// stripping the `\\?\` prefix from local drive paths.
pub fn normalize_windows_path(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(unc) = raw.strip_prefix(r"\\?\unc\") {
        format!(r"\\{unc}")
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned()
    }
}

/// Formats the `LocalServer32` command string for `exe`, normalizing verbatim
/// prefixes and quoting the executable path.
pub fn format_local_server_command(exe: &std::path::Path) -> String {
    let clean = normalize_windows_path(exe);
    format!("\"{clean}\" {TOAST_ACTIVATED_ARG}")
}

/// Metadata persisted to `notification-tokens.json` so clicking/replying to an
/// Action Center toast after full app exit still resolves `(slot, peer_id, topic_id, message_id)`
/// without storing any message body or plaintext content on disk.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct PersistedTokenEntry {
    token: String,
    slot: String,
    peer_id: i64,
    topic_id: Option<i32>,
    message_id: i32,
    group: String,
    tag: String,
    can_reply: bool,
    allow_mark_read: bool,
    redacted: bool,
    created_at_unix: u64,
}

fn filter_unexpired_persisted_tokens(
    entries: Vec<PersistedTokenEntry>,
    now_unix: u64,
    ttl_secs: u64,
    max_tokens: usize,
) -> Vec<PersistedTokenEntry> {
    let mut kept: Vec<PersistedTokenEntry> = entries
        .into_iter()
        .filter(|e| {
            !e.token.is_empty()
                && !e.slot.is_empty()
                && !e.group.is_empty()
                && !e.tag.is_empty()
                && e.created_at_unix > 0
                && now_unix.saturating_sub(e.created_at_unix) < ttl_secs
        })
        .collect();
    kept.sort_by_key(|e| std::cmp::Reverse(e.created_at_unix));
    kept.truncate(max_tokens);
    kept
}

/// Payload for an incoming chat message notification.
#[derive(Clone, Debug)]
pub struct ChatNotification {
    pub slot: String,
    pub peer_id: i64,
    pub topic_id: Option<i32>,
    pub message_id: i32,
    pub title: String,
    pub body: String,
    pub attribution: String,
    pub avatar_path: Option<PathBuf>,
    pub can_reply: bool,
    pub allow_mark_read: bool,
    pub redacted: bool,
    pub silent: bool,
}

impl ChatNotification {
    // All transports share the same last-line redaction, even for queued payloads.
    pub(crate) fn display_text(&self) -> (&str, &str) {
        if !self.redacted {
            return (&self.title, &self.body);
        }
        let body = match self.body.as_str() {
            "Новое сообщение (приложение заблокировано)" | "Новое сообщение (режим стримера)" => {
                self.body.as_str()
            }
            _ => "Новое сообщение",
        };
        ("project_alpha", body)
    }

    fn show_fallback(&self, app: &tauri::AppHandle) {
        let (title, body) = self.display_text();
        show_plugin_notification(app, title, body, self.silent);
    }
}

/// Payload for a local app notification (keyword radar, local channels, etc.).
#[derive(Clone, Debug)]
pub struct LocalNotification {
    pub title: String,
    pub body: String,
    pub silent: bool,
    pub slot: Option<String>,
    pub peer_id: Option<i64>,
}

// The generic plugin cannot guarantee silent delivery on Windows. Avoid
// playing an unexpected system sound when the WinRT transport failed.
fn allow_plugin_notification(windows: bool, silent: bool) -> bool {
    !windows || !silent
}

fn show_plugin_notification(app: &tauri::AppHandle, title: &str, body: &str, silent: bool) {
    use tauri_plugin_notification::NotificationExt;
    if allow_plugin_notification(cfg!(windows), silent) && crate::tray::notification_epoch().is_some() {
        let _ = app.notification().builder().title(title).body(body).show();
    }
}

impl LocalNotification {
    fn show_fallback(&self, app: &tauri::AppHandle) {
        show_plugin_notification(app, &self.title, &self.body, self.silent);
    }
}

/// Computes an opaque, Windows-Toast-safe group key (`<= 64` chars, `[a-z0-9_]`)
/// for `(slot, peer_id, topic_id)` without exposing raw IDs to external readers.
pub fn toast_group_key(slot: &str, peer_id: i64, topic_id: Option<i32>) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x100000001b3);
    };
    mix(slot.as_bytes());
    mix(&peer_id.to_le_bytes());
    // Telegram omits the thread header for many posts in the General topic.
    let topic = topic_id.filter(|&tid| tid != crate::forum::GENERAL_TOPIC);
    mix(&topic.unwrap_or(0).to_le_bytes());
    format!("c_{hash:016x}")
}

#[derive(Debug)]
pub(crate) struct ToastScope {
    pub(crate) slot: String,
    pub(crate) peer_id: i64,
    pub(crate) topic_id: Option<i32>,
    pub(crate) max_msg_id: Option<i32>,
}

impl ToastScope {
    pub(crate) fn new(
        slot: String,
        peer_id: i64,
        topic_id: Option<i32>,
        max_msg_id: Option<i32>,
    ) -> Self {
        Self {
            slot,
            peer_id,
            topic_id,
            max_msg_id,
        }
    }

    pub(crate) fn contains(
        &self,
        slot: &str,
        peer_id: i64,
        topic_id: Option<i32>,
        message_id: i32,
    ) -> bool {
        self.slot == slot
            && self.max_msg_id.is_none_or(|max| message_id <= max)
            && crate::updates::view_covers_message(
                crate::updates::ActiveView::new(Some(self.peer_id), self.topic_id),
                peer_id,
                topic_id,
            )
    }
}

/// Escapes text or attribute content for XML 1.0, stripping invalid control chars.
pub fn escape_xml(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\n' | '\r' | '\t' => out.push(' '),
            '\u{FFFE}' | '\u{FFFF}' => {}
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Encodes an absolute Windows filesystem path into a `file:///` URI with
/// RFC 3986 percent-encoding for spaces, non-ASCII (Cyrillic), and XML/URI chars.
pub fn file_path_to_uri(path: &std::path::Path) -> Option<String> {
    let s = path.to_str()?;
    let (is_unc, stripped) = if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        (true, rest)
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        (false, rest)
    } else if let Some(rest) = s.strip_prefix(r"\\") {
        (true, rest)
    } else {
        (false, s)
    };
    if stripped.is_empty() {
        return None;
    }
    let normalized = stripped.replace('\\', "/");
    let mut uri = String::from(if is_unc { "file://" } else { "file:///" });
    for (idx, b) in normalized.bytes().enumerate() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/')
            || (!is_unc && b == b':' && idx == 1);
        if keep {
            uri.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(uri, "%{b:02X}");
        }
    }
    Some(uri)
}

/// Builds Windows 10/11 Adaptive Toast XML for an incoming chat message.
pub fn build_chat_toast_xml(
    notif: &ChatNotification,
    token: &str,
    fallback_icon_uri: Option<&str>,
) -> String {
    let safe_token = escape_xml(token);
    let (title, body) = notif.display_text();
    let safe_title = escape_xml(title);
    let safe_body = escape_xml(body);
    let safe_attr = if notif.redacted {
        "project_alpha".to_owned()
    } else {
        escape_xml(&notif.attribution)
    };

    let logo_uri = if !notif.redacted {
        notif
            .avatar_path
            .as_deref()
            .and_then(file_path_to_uri)
            .or_else(|| fallback_icon_uri.map(str::to_owned))
    } else {
        fallback_icon_uri.map(str::to_owned)
    };

    let mut xml = String::with_capacity(640);
    xml.push_str(r#"<toast activationType="foreground" launch="op=open&amp;id="#);
    xml.push_str(&safe_token);
    xml.push_str(r#""><visual><binding template="ToastGeneric">"#);

    if let Some(uri) = logo_uri {
        let crop = if !notif.redacted && notif.avatar_path.is_some() {
            r#" hint-crop="circle""#
        } else {
            ""
        };
        xml.push_str(r#"<image placement="appLogoOverride""#);
        xml.push_str(crop);
        xml.push_str(r#" src=""#);
        xml.push_str(&escape_xml(&uri));
        xml.push_str(r#""/>"#);
    }

    xml.push_str(r#"<text hint-maxLines="1">"#);
    xml.push_str(&safe_title);
    xml.push_str(r#"</text><text hint-maxLines="2">"#);
    xml.push_str(&safe_body);
    xml.push_str(r#"</text>"#);
    if !safe_attr.is_empty() {
        xml.push_str(r#"<text placement="attribution">"#);
        xml.push_str(&safe_attr);
        xml.push_str(r#"</text>"#);
    }
    xml.push_str(r#"</binding></visual><actions>"#);

    if !notif.redacted && notif.can_reply {
        xml.push_str(r#"<input id="reply" type="text" placeHolderContent="Написать ответ…"/>"#);
        xml.push_str(r#"<action content="Ответить" arguments="op=reply&amp;id="#);
        xml.push_str(&safe_token);
        xml.push_str(r#"" activationType="foreground" hint-inputId="reply"/>"#);
    }
    if !notif.redacted && notif.allow_mark_read {
        xml.push_str(r#"<action content="Прочитать" arguments="op=read&amp;id="#);
        xml.push_str(&safe_token);
        xml.push_str(r#"" activationType="foreground"/>"#);
    }
    xml.push_str(r#"<action content="Открыть" arguments="op=open&amp;id="#);
    xml.push_str(&safe_token);
    xml.push_str(r#"" activationType="foreground"/>"#);
    xml.push_str(r#"</actions>"#);

    if notif.silent {
        xml.push_str(r#"<audio silent="true"/>"#);
    }
    xml.push_str(r#"</toast>"#);
    xml
}

/// Builds Windows 10/11 Adaptive Toast XML for a local app notification.
pub fn build_local_toast_xml(
    notif: &LocalNotification,
    local_id: &str,
    fallback_icon_uri: Option<&str>,
) -> String {
    let safe_title = escape_xml(&notif.title);
    let safe_body = escape_xml(&notif.body);
    let safe_id = escape_xml(local_id);
    let mut xml = String::with_capacity(440);
    xml.push_str(r#"<toast activationType="foreground" launch="op=focus&amp;id="#);
    xml.push_str(&safe_id);
    xml.push_str(r#""><visual><binding template="ToastGeneric">"#);
    if let Some(uri) = fallback_icon_uri {
        xml.push_str(r#"<image placement="appLogoOverride" src=""#);
        xml.push_str(&escape_xml(uri));
        xml.push_str(r#""/>"#);
    }
    xml.push_str(r#"<text hint-maxLines="1">"#);
    xml.push_str(&safe_title);
    xml.push_str(r#"</text><text hint-maxLines="3">"#);
    xml.push_str(&safe_body);
    xml.push_str(r#"</text><text placement="attribution">project_alpha</text></binding></visual>"#);
    if notif.silent {
        xml.push_str(r#"<audio silent="true"/>"#);
    }
    xml.push_str(r#"</toast>"#);
    xml
}

/// Parses `op=...&id=...` query arguments from Toast activation payloads.
pub fn parse_activation_args(raw: &str) -> (String, String) {
    let mut op = String::new();
    let mut id = String::new();
    for pair in raw.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            match k {
                "op" => op = v.to_owned(),
                "id" => id = v.to_owned(),
                _ => {}
            }
        }
    }
    (op, id)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use parking_lot::Mutex;
    use rustc_hash::FxHashMap as HashMap;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, OnceLock, mpsc};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use tauri::{AppHandle, Manager};
    use windows::{
        Data::Xml::Dom::XmlDocument,
        Foundation::{DateTime, IPropertyValue, PropertyValue, TypedEventHandler},
        UI::Notifications::{
            NotificationSetting, ToastActivatedEventArgs, ToastDismissedEventArgs,
            ToastFailedEventArgs, ToastNotification, ToastNotificationManager,
        },
        Win32::{
            Foundation::{CLASS_E_NOAGGREGATION, E_POINTER, PROPERTYKEY},
            System::{
                Com::{
                    CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, CoCreateInstance,
                    CoRegisterClassObject, CoRevokeClassObject, CoTaskMemAlloc, IClassFactory,
                    IClassFactory_Impl, IPersistFile, REGCLS_MULTIPLEUSE,
                    StructuredStorage::PROPVARIANT,
                },
                Registry::{
                    HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
                    RegCloseKey, RegCreateKeyExW, RegSetValueExW,
                },
                Variant::{VT_CLSID, VT_LPWSTR},
                WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
            },
            UI::{
                Notifications::{
                    INotificationActivationCallback, INotificationActivationCallback_Impl,
                    NOTIFICATION_USER_INPUT_DATA,
                },
                Shell::{
                    IShellLinkW, PropertiesSystem::IPropertyStore, SHStrDupW,
                    SetCurrentProcessExplicitAppUserModelID, ShellLink,
                },
            },
        },
        core::{GUID, HSTRING, IInspectable, IUnknown, Interface, PCWSTR, Ref},
    };

    const APP_ICON_PNG: &[u8] = include_bytes!("../icons/system/128x128.png");
    const MAX_LIVE_TOASTS: usize = 32;
    const MAX_TOKENS: usize = 256;
    const TOKEN_TTL: Duration = Duration::from_secs(24 * 60 * 60);
    const ACTIVATION_DEDUP_WINDOW: Duration = Duration::from_secs(3);

    /// Dedicated COM CLSID for `project_alpha`'s out-of-process `LocalServer32` toast activator.
    const TOAST_ACTIVATOR_CLSID_STR: &str = "{7E3B9C14-4A82-4F6D-9B2E-5C1D8F3A2041}";
    const TOAST_ACTIVATOR_CLSID: GUID = GUID::from_u128(0x7e3b9c14_4a82_4f6d_9b2e_5c1d8f3a2041);

    const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 5,
    };
    const PKEY_APP_USER_MODEL_TOAST_ACTIVATOR_CLSID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 26,
    };

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum ReplyState {
        Idle,
        InFlight,
        Done,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum ToastOp {
        Focus,
        Open,
        Reply,
        Read,
    }

    fn parse_toast_op(raw: &str) -> Option<ToastOp> {
        match raw {
            "" | "open" => Some(ToastOp::Open),
            "focus" => Some(ToastOp::Focus),
            "reply" => Some(ToastOp::Reply),
            "read" => Some(ToastOp::Read),
            _ => None,
        }
    }

    #[derive(Clone, Debug)]
    struct TokenEntry {
        slot: String,
        peer_id: i64,
        topic_id: Option<i32>,
        message_id: i32,
        group: String,
        tag: String,
        can_reply: bool,
        allow_mark_read: bool,
        redacted: bool,
        privacy_gen: u64,
        expires_at: Instant,
        created_at_unix: u64,
        reply_state: ReplyState,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    enum NormalizedReply {
        Empty,
        TooLong,
        Valid(String),
    }

    fn normalize_reply_input(raw: &str) -> NormalizedReply {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return NormalizedReply::Empty;
        }
        if trimmed.chars().count() > MAX_REPLY_CHARS {
            return NormalizedReply::TooLong;
        }
        NormalizedReply::Valid(trimmed.to_owned())
    }

    type ActivationDedupMap = Arc<Mutex<HashMap<(String, String), Instant>>>;

    fn now_unix_secs() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }

    fn token_store_path(app: &AppHandle) -> Option<PathBuf> {
        let base = app
            .path()
            .app_local_data_dir()
            .or_else(|_| app.path().app_cache_dir())
            .ok()?;
        Some(base.join("notification-tokens.json"))
    }

    fn load_persisted_tokens(app: &AppHandle, privacy_gen: u64) -> HashMap<String, TokenEntry> {
        let Some(path) = token_store_path(app) else {
            return HashMap::default();
        };
        let Ok(raw) = std::fs::read(&path) else {
            return HashMap::default();
        };
        let Ok(parsed) = serde_json::from_slice::<Vec<PersistedTokenEntry>>(&raw) else {
            return HashMap::default();
        };
        let now_u = now_unix_secs();
        let now_inst = Instant::now();
        let tg = app.try_state::<crate::tg::Telegram>();
        let filtered = filter_unexpired_persisted_tokens(parsed, now_u, TOKEN_TTL.as_secs(), MAX_TOKENS);
        let mut out = HashMap::with_capacity_and_hasher(filtered.len(), Default::default());
        for entry in filtered {
            if let Some(tg_ref) = tg.as_deref() {
                if tg_ref.security.is_slot_hidden_now(&entry.slot)
                    || tg_ref.security.should_hide_notifications(&entry.slot)
                {
                    continue;
                }
            }
            let age = now_u.saturating_sub(entry.created_at_unix);
            let remaining = TOKEN_TTL.saturating_sub(Duration::from_secs(age));
            if remaining.is_zero() {
                continue;
            }
            out.insert(
                entry.token,
                TokenEntry {
                    slot: entry.slot,
                    peer_id: entry.peer_id,
                    topic_id: entry.topic_id,
                    message_id: entry.message_id,
                    group: entry.group,
                    tag: entry.tag,
                    can_reply: entry.can_reply,
                    allow_mark_read: entry.allow_mark_read,
                    redacted: entry.redacted,
                    privacy_gen,
                    expires_at: now_inst + remaining,
                    created_at_unix: entry.created_at_unix,
                    reply_state: ReplyState::Idle,
                },
            );
        }
        out
    }

    fn persist_tokens_snapshot(
        path: Option<&Path>,
        tokens: &Arc<Mutex<HashMap<String, TokenEntry>>>,
    ) -> Result<(), String> {
        let Some(path) = path else {
            return Ok(());
        };
        let now_inst = Instant::now();
        let snapshot: Vec<PersistedTokenEntry> = {
            let map = tokens.lock();
            map.iter()
                .filter(|(_, v)| now_inst < v.expires_at)
                .map(|(k, v)| PersistedTokenEntry {
                    token: k.clone(),
                    slot: v.slot.clone(),
                    peer_id: v.peer_id,
                    topic_id: v.topic_id,
                    message_id: v.message_id,
                    group: v.group.clone(),
                    tag: v.tag.clone(),
                    can_reply: v.can_reply,
                    allow_mark_read: v.allow_mark_read,
                    redacted: v.redacted,
                    created_at_unix: v.created_at_unix,
                })
                .collect()
        };
        if snapshot.is_empty() {
            return match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(err) => Err(format!("failed to remove notification-tokens.json: {err}")),
            };
        }
        let bytes = serde_json::to_vec(&snapshot)
            .map_err(|err| format!("failed to serialize notification tokens: {err}"))?;
        crate::config::write_private_json(path, &bytes)
            .map_err(|err| format!("failed to write notification-tokens.json: {err}"))
    }

    #[windows_core::implement(INotificationActivationCallback)]
    struct ToastActivationCallback {
        app: AppHandle,
        aumid: String,
        tokens: Arc<Mutex<HashMap<String, TokenEntry>>>,
        dedup: ActivationDedupMap,
    }

    impl INotificationActivationCallback_Impl for ToastActivationCallback_Impl {
        fn Activate(
            &self,
            appusermodelid: &PCWSTR,
            invokedargs: &PCWSTR,
            data: *const NOTIFICATION_USER_INPUT_DATA,
            count: u32,
        ) -> windows_core::Result<()> {
            if !appusermodelid.is_null() {
                if let Ok(incoming_aumid) = unsafe { appusermodelid.to_string() } {
                    if !incoming_aumid.is_empty()
                        && !incoming_aumid.eq_ignore_ascii_case(&self.aumid)
                    {
                        return Ok(());
                    }
                }
            }
            let raw_args = if !invokedargs.is_null() {
                unsafe { invokedargs.to_string().unwrap_or_default() }
            } else {
                String::new()
            };
            let mut reply_text = NormalizedReply::Empty;
            if !data.is_null() && count > 0 {
                let slice = unsafe { std::slice::from_raw_parts(data, (count as usize).min(32)) };
                for item in slice {
                    let key = if !item.Key.is_null() {
                        unsafe { item.Key.to_string().unwrap_or_default() }
                    } else {
                        String::new()
                    };
                    if key.eq_ignore_ascii_case("reply") && !item.Value.is_null() {
                        if let Ok(val) = unsafe { item.Value.to_string() } {
                            reply_text = normalize_reply_input(&val);
                        }
                        break;
                    }
                }
            }
            handle_toast_activation(
                self.app.clone(),
                Arc::clone(&self.tokens),
                Arc::clone(&self.dedup),
                raw_args,
                reply_text,
            );
            Ok(())
        }
    }

    #[windows_core::implement(IClassFactory)]
    struct ToastActivatorFactory {
        app: AppHandle,
        aumid: String,
        tokens: Arc<Mutex<HashMap<String, TokenEntry>>>,
        dedup: ActivationDedupMap,
    }

    impl IClassFactory_Impl for ToastActivatorFactory_Impl {
        fn CreateInstance(
            &self,
            punkouter: Ref<IUnknown>,
            riid: *const GUID,
            ppvobject: *mut *mut core::ffi::c_void,
        ) -> windows_core::Result<()> {
            if ppvobject.is_null() || riid.is_null() {
                return Err(E_POINTER.into());
            }
            unsafe { *ppvobject = core::ptr::null_mut() };
            if punkouter.is_some() {
                return Err(CLASS_E_NOAGGREGATION.into());
            }
            let callback: INotificationActivationCallback = ToastActivationCallback {
                app: self.app.clone(),
                aumid: self.aumid.clone(),
                tokens: Arc::clone(&self.tokens),
                dedup: Arc::clone(&self.dedup),
            }
            .into();
            unsafe { callback.query(riid, ppvobject).ok() }
        }

        fn LockServer(&self, _flock: windows_core::BOOL) -> windows_core::Result<()> {
            Ok(())
        }
    }

    struct ComClassRegistration(Option<u32>);
    impl Drop for ComClassRegistration {
        fn drop(&mut self) {
            if let Some(cookie) = self.0.take() {
                let _ = unsafe { CoRevokeClassObject(cookie) };
            }
        }
    }

    enum ToastCmd {
        ShowChat {
            notif: ChatNotification,
            token: String,
            group: String,
            tag: String,
            privacy_gen: u64,
        },
        ShowLocal {
            notif: LocalNotification,
            local_id: String,
            privacy_gen: u64,
        },
        ClearChat(ToastScope),
        ClearTag {
            group: String,
            tag: String,
            expected_token: Option<String>,
        },
        ClearAll {
            min_gen: u64,
            ack: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
        },
        Shutdown,
    }

    struct ToastService {
        tx: mpsc::Sender<ToastCmd>,
        seq: AtomicU64,
        worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    }

    static SERVICE: OnceLock<ToastService> = OnceLock::new();
    static TOKENS_PATH_GLOBAL: OnceLock<PathBuf> = OnceLock::new();
    static PRIVACY_GEN: AtomicU64 = AtomicU64::new(1);
    /// Serializes `PRIVACY_GEN` transitions + queue submission so `ClearAll`
    /// can never race behind a newer notification carrying the new generation.
    static ENQUEUE_LOCK: Mutex<()> = Mutex::new(());

    struct RoInitGuard(bool);
    impl Drop for RoInitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { RoUninitialize() };
            }
        }
    }

    fn write_reg_sz(hkey: HKEY, name: Option<&str>, value: &str) {
        let wide_name = name.map(HSTRING::from);
        let wide_val: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = unsafe {
            std::slice::from_raw_parts(wide_val.as_ptr() as *const u8, wide_val.len() * 2)
        };
        let name_ptr = match wide_name.as_ref() {
            Some(n) => PCWSTR(n.as_ptr()),
            None => PCWSTR::null(),
        };
        let _ = unsafe { RegSetValueExW(hkey, name_ptr, None, REG_SZ, Some(bytes)) };
    }

    fn register_hkcu_aumid(aumid: &str, display_name: &str, icon_path: Option<&Path>) {
        let subkey = format!(r"Software\Classes\AppUserModelId\{aumid}");
        let wide_subkey = HSTRING::from(&subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                &wide_subkey,
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            )
        };
        if status.is_ok() {
            write_reg_sz(hkey, Some("DisplayName"), display_name);
            write_reg_sz(hkey, Some("IconBackgroundColor"), "FF0D1118");
            write_reg_sz(hkey, Some("CustomActivator"), TOAST_ACTIVATOR_CLSID_STR);
            if let Some(icon) = icon_path {
                let clean = normalize_windows_path(icon);
                write_reg_sz(hkey, Some("IconUri"), &clean);
            }
            let _ = unsafe { RegCloseKey(hkey) };
        }
    }

    /// Registers `HKCU\Software\Classes\CLSID\{TOAST_ACTIVATOR_CLSID}\LocalServer32`
    /// so Windows Action Center wakes `project_alpha.exe` via COM when a toast is clicked
    /// or replied to even after the user fully quit the application.
    fn register_hkcu_toast_activator(exe: &Path) {
        let subkey = format!(r"Software\Classes\CLSID\{TOAST_ACTIVATOR_CLSID_STR}\LocalServer32");
        let wide_subkey = HSTRING::from(&subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                &wide_subkey,
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            )
        };
        if status.is_ok() {
            let cmd = format_local_server_command(exe);
            write_reg_sz(hkey, None, &cmd);
            let _ = unsafe { RegCloseKey(hkey) };
        }
    }

    /// Creates/updates a per-user Start Menu `.lnk` carrying `PKEY_AppUserModel_ID`
    /// so Windows 10/11 Action Center always binds toasts for a portable `.exe`.
    fn ensure_start_menu_shortcut(aumid: &str, display_name: &str, exe: &Path) {
        let Some(appdata) = std::env::var_os("APPDATA") else {
            return;
        };
        let programs_dir = PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs");
        if std::fs::create_dir_all(&programs_dir).is_err() {
            return;
        }
        let lnk_path = programs_dir.join(format!("{display_name}.lnk"));
        let Ok(link) =
            (unsafe { CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER) })
        else {
            return;
        };
        let clean_exe = normalize_windows_path(exe);
        let exe_w = HSTRING::from(&clean_exe);
        let desc_w = HSTRING::from(display_name);
        unsafe {
            if link.SetPath(&exe_w).is_err() {
                return;
            }
            let _ = link.SetDescription(&desc_w);
            let _ = link.SetIconLocation(&exe_w, 0);
            if let Some(dir) = exe.parent() {
                let clean_dir = normalize_windows_path(dir);
                let _ = link.SetWorkingDirectory(&HSTRING::from(&clean_dir));
            }
            let Ok(store) = link.cast::<IPropertyStore>() else {
                return;
            };
            let Ok(text) = SHStrDupW(&HSTRING::from(aumid)) else {
                return;
            };
            let mut prop_id = PROPVARIANT::default();
            {
                let inner = &mut prop_id.Anonymous.Anonymous;
                inner.vt = VT_LPWSTR;
                inner.Anonymous.pwszVal = text;
            }
            if store.SetValue(&PKEY_APP_USER_MODEL_ID, &prop_id).is_err() {
                return;
            }
            let clsid_mem = CoTaskMemAlloc(std::mem::size_of::<GUID>()) as *mut GUID;
            if clsid_mem.is_null() {
                return;
            }
            *clsid_mem = TOAST_ACTIVATOR_CLSID;
            let mut prop_clsid = PROPVARIANT::default();
            {
                let inner = &mut prop_clsid.Anonymous.Anonymous;
                inner.vt = VT_CLSID;
                inner.Anonymous.puuid = clsid_mem;
            }
            if store
                .SetValue(&PKEY_APP_USER_MODEL_TOAST_ACTIVATOR_CLSID, &prop_clsid)
                .is_err()
            {
                return;
            }
            if store.Commit().is_err() {
                return;
            }
            if let Ok(persist) = link.cast::<IPersistFile>() {
                let _ = persist.Save(&HSTRING::from(lnk_path.as_os_str()), true);
            }
        }
    }

    fn ensure_cached_app_icon(app: &AppHandle) -> Option<PathBuf> {
        let base = app
            .path()
            .app_local_data_dir()
            .or_else(|_| app.path().app_cache_dir())
            .ok()?;
        let dir = base.join("notification-assets");
        std::fs::create_dir_all(&dir).ok()?;
        let path = dir.join("app-icon.png");
        let needs_write = std::fs::metadata(&path)
            .map(|m| m.len() != APP_ICON_PNG.len() as u64)
            .unwrap_or(true);
        if needs_write {
            let tmp = dir.join("app-icon.png.tmp");
            if std::fs::write(&tmp, APP_ICON_PNG).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
        path.exists().then_some(path)
    }

    fn extract_reply_input(args: &ToastActivatedEventArgs) -> NormalizedReply {
        let Ok(map) = args.UserInput() else {
            return NormalizedReply::Empty;
        };
        let key = HSTRING::from("reply");
        if !map.HasKey(&key).unwrap_or(false) {
            return NormalizedReply::Empty;
        }
        let Ok(val) = map.Lookup(&key) else {
            return NormalizedReply::Empty;
        };
        let Ok(prop) = val.cast::<IPropertyValue>() else {
            return NormalizedReply::Empty;
        };
        let Ok(text) = prop.GetString() else {
            return NormalizedReply::Empty;
        };
        normalize_reply_input(&text.to_string())
    }

    pub(crate) fn current_privacy_gen() -> u64 {
        PRIVACY_GEN.load(Ordering::Acquire)
    }

    fn is_app_locked(app: &AppHandle, tg: &crate::tg::Telegram, slot: &str) -> bool {
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        passcode_locked
            || tg.security.is_slot_hidden_now(slot)
            || tg.security.should_hide_notifications(slot)
    }

    pub(crate) fn normalize_chat_for_current_privacy(
        app: &AppHandle,
        mut notif: ChatNotification,
    ) -> Option<ChatNotification> {
        let Some(tg) = app.try_state::<crate::tg::Telegram>() else {
            return Some(notif);
        };
        if tg.security.is_slot_hidden_now(&notif.slot)
            || tg.security.should_hide_notifications(&notif.slot)
        {
            return None;
        }
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        if tg.settings.snapshot().streamer_mode || crate::tray::notification_epoch().is_none() {
            return None;
        }
        notif.silent |= tg.settings.silence_native_sound(false);
        let priv_cfg = tg.settings.privacy_for(&notif.slot);
        let is_spoiler = priv_cfg.spoiler_chat_ids.contains(&notif.peer_id);
        if passcode_locked || is_spoiler {
            notif.redacted = true;
            notif.avatar_path = None;
            notif.can_reply = false;
            notif.allow_mark_read = false;
            notif.title = "project_alpha".to_owned();
            notif.body = if passcode_locked {
                "Новое сообщение (приложение заблокировано)".to_owned()
            } else {
                "Новое сообщение".to_owned()
            };
        } else if priv_cfg.ghost_read {
            notif.allow_mark_read = false;
        }
        Some(notif)
    }

    pub(crate) fn normalize_local_for_current_privacy(
        app: &AppHandle,
        mut notif: LocalNotification,
    ) -> Option<LocalNotification> {
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        let tg = app.try_state::<crate::tg::Telegram>();
        notif.silent |= tg.as_deref().is_some_and(|tg| tg.settings.silence_native_sound(false));
        let mut is_spoiler = false;
        if let (Some(tg), Some(slot)) = (tg.as_deref(), notif.slot.as_deref()) {
            if tg.security.is_slot_hidden_now(slot) || tg.security.should_hide_notifications(slot) {
                return None;
            }
            if let Some(peer_id) = notif.peer_id {
                let priv_cfg = tg.settings.privacy_for(slot);
                is_spoiler = priv_cfg.spoiler_chat_ids.contains(&peer_id);
            }
        }
        if tg.as_deref().is_some_and(|tg| tg.settings.snapshot().streamer_mode) || crate::tray::notification_epoch().is_none() {
            return None;
        }
        if passcode_locked || is_spoiler {
            notif.title = "project_alpha".to_owned();
            notif.body = if passcode_locked {
                "Новое уведомление (приложение заблокировано)".to_owned()
            } else {
                "Новое сообщение".to_owned()
            };
        }
        Some(notif)
    }

    pub(crate) fn can_execute_chat_action_fields(
        app: &AppHandle,
        tg: &crate::tg::Telegram,
        slot: &str,
        peer_id: i64,
        redacted: bool,
        privacy_gen: u64,
        require_non_ghost: bool,
    ) -> bool {
        if PRIVACY_GEN.load(Ordering::Acquire) != privacy_gen {
            return false;
        }
        if redacted || is_app_locked(app, tg, slot) {
            return false;
        }
        if tg.settings.snapshot().streamer_mode {
            return false;
        }
        let priv_cfg = tg.settings.privacy_for(slot);
        if priv_cfg.spoiler_chat_ids.contains(&peer_id) {
            return false;
        }
        if require_non_ghost && priv_cfg.ghost_read {
            return false;
        }
        true
    }

    fn can_execute_chat_action(
        app: &AppHandle,
        tg: &crate::tg::Telegram,
        entry: &TokenEntry,
        require_non_ghost: bool,
    ) -> bool {
        can_execute_chat_action_fields(
            app,
            tg,
            &entry.slot,
            entry.peer_id,
            entry.redacted,
            entry.privacy_gen,
            require_non_ghost,
        )
    }

    pub(crate) async fn wait_for_slot_ready_fields(
        app: &AppHandle,
        tg: &crate::tg::Telegram,
        slot: &str,
        peer_id: i64,
        redacted: bool,
        privacy_gen: u64,
        require_non_ghost: bool,
    ) -> SlotReady {
        let work = async {
            loop {
                if !can_execute_chat_action_fields(
                    app,
                    tg,
                    slot,
                    peer_id,
                    redacted,
                    privacy_gen,
                    require_non_ghost,
                ) {
                    return SlotReady::Denied;
                }
                match tg.handles_for(slot).await {
                    Ok(_) => return SlotReady::Ready,
                    Err(err)
                        if err.code == "ACCOUNT_GONE"
                            || err.code == "SLOT_INVALID"
                            || err.code == "NOT_AUTHORIZED" =>
                    {
                        return SlotReady::Denied;
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(12), work)
            .await
            .unwrap_or(SlotReady::TimedOut)
    }

    async fn wait_for_slot_ready(
        app: &AppHandle,
        tg: &crate::tg::Telegram,
        entry: &TokenEntry,
        require_non_ghost: bool,
    ) -> SlotReady {
        wait_for_slot_ready_fields(
            app,
            tg,
            &entry.slot,
            entry.peer_id,
            entry.redacted,
            entry.privacy_gen,
            require_non_ghost,
        )
        .await
    }

    fn handle_toast_activation(
        app: AppHandle,
        tokens: Arc<Mutex<HashMap<String, TokenEntry>>>,
        dedup: ActivationDedupMap,
        raw_args: String,
        reply_text: NormalizedReply,
    ) {
        let (op_raw, token_id) = parse_activation_args(&raw_args);
        let Some(op) = parse_toast_op(&op_raw) else {
            return;
        };
        // Deduplicate dual delivery if Windows invokes both WinRT Toast::Activated and COM Activate.
        {
            let mut seen = dedup.lock();
            let now = Instant::now();
            seen.retain(|_, t| now.duration_since(*t) < ACTIVATION_DEDUP_WINDOW);
            let key = (op_raw.clone(), token_id.clone());
            if seen.contains_key(&key) {
                return;
            }
            seen.insert(key, now);
        }
        if op == ToastOp::Focus {
            crate::tray::show_main(&app);
            return;
        }
        let Some(tg) = app.try_state::<crate::tg::Telegram>() else {
            crate::tray::show_main(&app);
            return;
        };

        let entry = {
            let mut map = tokens.lock();
            let now = Instant::now();
            map.retain(|_, v| now < v.expires_at);
            let Some(e) = map.get(&token_id) else {
                if op == ToastOp::Open {
                    crate::tray::show_main(&app);
                }
                return;
            };
            e.clone()
        };

        match op {
            ToastOp::Reply => {
                if !entry.can_reply || entry.redacted {
                    return;
                }
                let reply = match reply_text {
                    NormalizedReply::Valid(text) => text,
                    NormalizedReply::TooLong => {
                        tracing::warn!(
                            peer_id = entry.peer_id,
                            "toast quick reply exceeded {MAX_REPLY_CHARS} chars; opening chat"
                        );
                        crate::tray::dispatch_shell_action(
                            &app,
                            crate::tray::ShellAction::OpenPeer {
                                slot: entry.slot,
                                peer_id: entry.peer_id,
                                topic_id: entry.topic_id,
                            },
                            true,
                        );
                        return;
                    }
                    NormalizedReply::Empty => return,
                };
                if !can_execute_chat_action(&app, &tg, &entry, false) {
                    crate::tray::dispatch_shell_action(
                        &app,
                        crate::tray::ShellAction::OpenPeer {
                            slot: entry.slot,
                            peer_id: entry.peer_id,
                            topic_id: entry.topic_id,
                        },
                        true,
                    );
                    return;
                }
                // Atomically claim InFlight ONLY after input and privacy validation succeed.
                {
                    let mut map = tokens.lock();
                    let Some(slot_entry) = map.get_mut(&token_id) else {
                        return;
                    };
                    if slot_entry.reply_state != ReplyState::Idle {
                        return;
                    }
                    slot_entry.reply_state = ReplyState::InFlight;
                }
                let app_clone = app.clone();
                let tokens_done = Arc::clone(&tokens);
                let claimed_token = token_id.clone();
                let entry_for_task = entry.clone();
                tauri::async_runtime::spawn(async move {
                    let tg = app_clone.state::<crate::tg::Telegram>();
                    match wait_for_slot_ready(&app_clone, &tg, &entry_for_task, false).await {
                        SlotReady::Ready => {}
                        SlotReady::Denied => {
                            if let Some(e) = tokens_done.lock().get_mut(&claimed_token) {
                                e.reply_state = ReplyState::Idle;
                            }
                            return;
                        }
                        SlotReady::TimedOut => {
                            tracing::warn!(
                                peer_id = entry_for_task.peer_id,
                                "toast quick reply timed out waiting for account connection"
                            );
                            if let Some(e) = tokens_done.lock().get_mut(&claimed_token) {
                                e.reply_state = ReplyState::Idle;
                            }
                            crate::tray::dispatch_shell_action(
                                &app_clone,
                                crate::tray::ShellAction::OpenPeer {
                                    slot: entry_for_task.slot,
                                    peer_id: entry_for_task.peer_id,
                                    topic_id: entry_for_task.topic_id,
                                },
                                true,
                            );
                            return;
                        }
                    }
                    match crate::chats::send_message_with_options(
                        &tg,
                        Some(&entry_for_task.slot),
                        entry_for_task.peer_id,
                        &reply,
                        None,
                        false,
                        None,
                        entry_for_task.topic_id,
                        false,
                    )
                    .await
                    {
                        Ok(_) => {
                            if let Some(e) = tokens_done.lock().get_mut(&claimed_token) {
                                e.reply_state = ReplyState::Done;
                            }
                            clear_tag_raw(
                                &entry_for_task.group,
                                &entry_for_task.tag,
                                Some(&claimed_token),
                            );
                        }
                        Err(err) => {
                            tracing::warn!(?err, peer_id = entry_for_task.peer_id, "toast quick reply failed");
                            if let Some(e) = tokens_done.lock().get_mut(&claimed_token) {
                                e.reply_state = ReplyState::Idle;
                            }
                            crate::tray::dispatch_shell_action(
                                &app_clone,
                                crate::tray::ShellAction::OpenPeer {
                                    slot: entry_for_task.slot,
                                    peer_id: entry_for_task.peer_id,
                                    topic_id: entry_for_task.topic_id,
                                },
                                true,
                            );
                        }
                    }
                });
            }
            ToastOp::Read => {
                if !entry.allow_mark_read || !can_execute_chat_action(&app, &tg, &entry, true) {
                    return;
                }
                let app_clone = app.clone();
                let entry_for_task = entry.clone();
                tauri::async_runtime::spawn(async move {
                    let tg = app_clone.state::<crate::tg::Telegram>();
                    if wait_for_slot_ready(&app_clone, &tg, &entry_for_task, true).await
                        != SlotReady::Ready
                    {
                        return;
                    }
                    let res = if let Some(tid) = entry_for_task.topic_id {
                        crate::forum::mark_topic_read(
                            &tg,
                            Some(&entry_for_task.slot),
                            entry_for_task.peer_id,
                            tid,
                            entry_for_task.message_id,
                        )
                        .await
                    } else {
                        crate::chats::mark_read(&tg, Some(&entry_for_task.slot), entry_for_task.peer_id).await
                    };
                    match res {
                        Ok(()) => clear_chat_up_to(
                            &entry_for_task.slot,
                            entry_for_task.peer_id,
                            entry_for_task.topic_id,
                            entry_for_task.message_id,
                        ),
                        Err(err) => {
                            tracing::warn!(?err, peer_id = entry_for_task.peer_id, "toast mark_read failed");
                        }
                    }
                });
            }
            ToastOp::Open => {
                crate::tray::dispatch_shell_action(
                    &app,
                    crate::tray::ShellAction::OpenPeer {
                        slot: entry.slot,
                        peer_id: entry.peer_id,
                        topic_id: entry.topic_id,
                    },
                    true,
                );
            }
            ToastOp::Focus => {}
        }
    }

    fn expiration_24h_from_now() -> Option<windows::Foundation::IReference<DateTime>> {
        // Windows FILETIME epoch starts 1601-01-01 (11_644_473_600 seconds before UNIX_EPOCH),
        // measured in 100-nanosecond ticks.
        const UNIX_TO_WIN_SECS: i64 = 11_644_473_600;
        const TICKS_PER_SEC: i64 = 10_000_000;
        let unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs() as i64;
        let universal_time = (unix_secs + UNIX_TO_WIN_SECS + 24 * 60 * 60) * TICKS_PER_SEC;
        PropertyValue::CreateDateTime(DateTime {
            UniversalTime: universal_time,
        })
        .ok()?
        .cast()
        .ok()
    }

    #[allow(clippy::too_many_arguments)]
    fn show_xml_toast(
        app: &AppHandle,
        aumid_h: &HSTRING,
        notifier: &windows::UI::Notifications::ToastNotifier,
        tokens: &Arc<Mutex<HashMap<String, TokenEntry>>>,
        dedup: &ActivationDedupMap,
        live_toasts: &mut HashMap<(String, String), (u64, ToastNotification)>,
        toast_seq: &mut u64,
        xml_str: &str,
        group: Option<&str>,
        tag: Option<&str>,
        privacy_gen: u64,
    ) -> windows::core::Result<Option<bool>> {
        if let Ok(setting) = notifier.Setting() {
            if setting != NotificationSetting::Enabled {
                tracing::debug!(?setting, "Windows toast notifier currently suppressed by OS settings");
                return Ok(None);
            }
        }
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml_str))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        *toast_seq = toast_seq.wrapping_add(1);
        let eff_group = group.unwrap_or("default").to_owned();
        let eff_tag = tag
            .map(str::to_owned)
            .unwrap_or_else(|| format!("seq_{}", *toast_seq));
        let _ = toast.SetGroup(&HSTRING::from(&eff_group));
        let _ = toast.SetTag(&HSTRING::from(&eff_tag));
        if let Some(exp) = expiration_24h_from_now() {
            let _ = toast.SetExpirationTime(&exp);
        }

        let app_act = app.clone();
        let tokens_act = Arc::clone(tokens);
        let dedup_act = Arc::clone(dedup);
        let _ = toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
            move |_, args| {
                let raw_args = args
                    .as_ref()
                    .and_then(|insp| insp.cast::<ToastActivatedEventArgs>().ok())
                    .and_then(|ta| ta.Arguments().ok())
                    .map(|h| h.to_string())
                    .unwrap_or_default();
                let reply = args
                    .as_ref()
                    .and_then(|insp| insp.cast::<ToastActivatedEventArgs>().ok())
                    .map(|ta| extract_reply_input(&ta))
                    .unwrap_or(NormalizedReply::Empty);
                handle_toast_activation(
                    app_act.clone(),
                    Arc::clone(&tokens_act),
                    Arc::clone(&dedup_act),
                    raw_args,
                    reply,
                );
                Ok(())
            },
        ));

        let _ = toast.Failed(&TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(
            move |_, args| {
                let code = args
                    .as_ref()
                    .and_then(|a| a.ErrorCode().ok())
                    .map(|hr| hr.0)
                    .unwrap_or(0);
                tracing::warn!(hresult = format!("0x{:08x}", code as u32), "Windows toast delivery failed");
                Ok(())
            },
        ));

        let _ = toast.Dismissed(&TypedEventHandler::<ToastNotification, ToastDismissedEventArgs>::new(
            move |_, _| Ok(()),
        ));

        // XML and callback setup may race with a lock or a privacy-mode change.
        // A deliberate cancellation must also suppress the plugin fallback.
        if PRIVACY_GEN.load(Ordering::Acquire) != privacy_gen || crate::tray::notification_epoch().is_none() {
            return Ok(None);
        }
        notifier.Show(&toast)?;
        let key = (eff_group, eff_tag);
        live_toasts.insert(key, (*toast_seq, toast));
        let mut evicted_tokens = false;
        while live_toasts.len() > MAX_LIVE_TOASTS {
            if let Some(oldest_key) = live_toasts
                .iter()
                .min_by_key(|(_, (seq, _))| *seq)
                .map(|(k, _)| k.clone())
            {
                live_toasts.remove(&oldest_key);
                {
                    let mut map = tokens.lock();
                    let before = map.len();
                    map.retain(|_, v| !(v.group == oldest_key.0 && v.tag == oldest_key.1));
                    if map.len() != before {
                        evicted_tokens = true;
                    }
                }
                if let Ok(history) = ToastNotificationManager::History() {
                    let _ = history.RemoveGroupedTagWithId(
                        &HSTRING::from(&oldest_key.1),
                        &HSTRING::from(&oldest_key.0),
                        aumid_h,
                    );
                }
            } else {
                break;
            }
        }
        Ok(Some(evicted_tokens))
    }

    pub fn init(app: &AppHandle) {
        crate::notify_window::init(app);
        if SERVICE.get().is_some() {
            return;
        }
        let aumid = app.config().identifier.clone();
        let icon_path = ensure_cached_app_icon(app);
        let fallback_icon_uri = icon_path.as_deref().and_then(file_path_to_uri);

        // Register portable per-user identity + COM LocalServer32 activator before showing windows or toasts.
        let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(&aumid)) };
        register_hkcu_aumid(&aumid, "project_alpha", icon_path.as_deref());
        if let Ok(exe) = std::env::current_exe() {
            register_hkcu_toast_activator(&exe);
        }

        let (tx, rx) = mpsc::channel::<ToastCmd>();
        let initial_gen = PRIVACY_GEN.load(Ordering::Acquire);
        let initial_tokens = load_persisted_tokens(app, initial_gen);
        let tokens_worker = Arc::new(Mutex::new(initial_tokens));
        let dedup_worker: ActivationDedupMap = Arc::new(Mutex::new(HashMap::default()));
        let tokens_path = token_store_path(app);
        if let Some(ref p) = tokens_path {
            let _ = TOKENS_PATH_GLOBAL.set(p.clone());
        }
        let app_worker = app.clone();
        let aumid_worker = aumid.clone();

        let spawned = std::thread::Builder::new()
            .name("windows-toast".into())
            .spawn(move || {
                let ro_ok = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_ok();
                let _guard = RoInitGuard(ro_ok);

                // Register out-of-process COM LocalServer32 activator for Action Center wake-up.
                let _com_reg = if ro_ok {
                    let factory: IClassFactory = ToastActivatorFactory {
                        app: app_worker.clone(),
                        aumid: aumid_worker.clone(),
                        tokens: Arc::clone(&tokens_worker),
                        dedup: Arc::clone(&dedup_worker),
                    }
                    .into();
                    let unknown: IUnknown = factory.into();
                    match unsafe {
                        CoRegisterClassObject(
                            &TOAST_ACTIVATOR_CLSID,
                            &unknown,
                            CLSCTX_LOCAL_SERVER,
                            REGCLS_MULTIPLEUSE,
                        )
                    } {
                        Ok(cookie) => ComClassRegistration(Some(cookie)),
                        Err(err) => {
                            tracing::warn!(%err, "failed to register COM LocalServer32 toast activator");
                            ComClassRegistration(None)
                        }
                    }
                } else {
                    ComClassRegistration(None)
                };

                if ro_ok {
                    if let Ok(exe) = std::env::current_exe() {
                        ensure_start_menu_shortcut(&aumid_worker, "project_alpha", &exe);
                    }
                }

                let aumid_h = HSTRING::from(&aumid_worker);
                let mut notifier = if ro_ok {
                    ToastNotificationManager::CreateToastNotifierWithId(&aumid_h).ok()
                } else {
                    None
                };
                let mut live_toasts: HashMap<(String, String), (u64, ToastNotification)> =
                    HashMap::default();
                live_toasts.reserve(MAX_LIVE_TOASTS);
                let mut toast_seq: u64 = 0;

                while let Ok(cmd) = rx.recv() {
                    if ro_ok && notifier.is_none() {
                        notifier =
                            ToastNotificationManager::CreateToastNotifierWithId(&aumid_h).ok();
                    }
                    match cmd {
                        ToastCmd::ShowChat {
                            notif,
                            token,
                            group,
                            tag,
                            privacy_gen,
                        } => {
                            if PRIVACY_GEN.load(Ordering::Acquire) != privacy_gen {
                                continue;
                            }
                            let Some(notif) = normalize_chat_for_current_privacy(&app_worker, notif)
                            else {
                                continue;
                            };
                            // Register token on the worker thread AFTER privacy validation so ClearAll
                            // can never race ahead and erase tokens for newer notifications.
                            // Reuse any unexpired token for the same (group, tag) so an in-flight
                            // activation callback that already resolved the token ID never sees it vanish.
                            let mut active_token = token;
                            let mut prior_entry: Option<(String, TokenEntry)> = None;
                            {
                                let mut map = tokens_worker.lock();
                                let now = Instant::now();
                                let mut prior_reply_state = ReplyState::Idle;
                                let mut existing_token: Option<String> = None;
                                for (k, existing) in map.iter() {
                                    if existing.group == group
                                        && existing.tag == tag
                                        && now < existing.expires_at
                                    {
                                        if existing_token.is_none() {
                                            existing_token = Some(k.clone());
                                            prior_entry = Some((k.clone(), existing.clone()));
                                        }
                                        match existing.reply_state {
                                            ReplyState::Done => {
                                                prior_reply_state = ReplyState::Done;
                                                break;
                                            }
                                            ReplyState::InFlight => {
                                                prior_reply_state = ReplyState::InFlight;
                                            }
                                            ReplyState::Idle => {}
                                        }
                                    }
                                }
                                if let Some(reused) = existing_token {
                                    active_token = reused;
                                }
                                map.retain(|_, v| {
                                    now < v.expires_at
                                        && !(v.group == group && v.tag == tag)
                                });
                                if map.len() >= MAX_TOKENS {
                                    if let Some((oldest_key, oldest_group, oldest_tag)) = map
                                        .iter()
                                        .min_by_key(|(_, v)| v.expires_at)
                                        .map(|(k, v)| (k.clone(), v.group.clone(), v.tag.clone()))
                                    {
                                        map.remove(&oldest_key);
                                        live_toasts.remove(&(oldest_group.clone(), oldest_tag.clone()));
                                        if ro_ok {
                                            if let Ok(history) = ToastNotificationManager::History() {
                                                let _ = history.RemoveGroupedTagWithId(
                                                    &HSTRING::from(&oldest_tag),
                                                    &HSTRING::from(&oldest_group),
                                                    &aumid_h,
                                                );
                                            }
                                        }
                                    }
                                }
                                map.insert(
                                    active_token.clone(),
                                    TokenEntry {
                                        slot: notif.slot.clone(),
                                        peer_id: notif.peer_id,
                                        topic_id: notif.topic_id,
                                        message_id: notif.message_id,
                                        group: group.clone(),
                                        tag: tag.clone(),
                                        can_reply: notif.can_reply,
                                        allow_mark_read: notif.allow_mark_read,
                                        redacted: notif.redacted,
                                        privacy_gen,
                                        expires_at: now + TOKEN_TTL,
                                        created_at_unix: now_unix_secs(),
                                        reply_state: prior_reply_state,
                                    },
                                );
                            }
                            let xml = build_chat_toast_xml(
                                &notif,
                                &active_token,
                                fallback_icon_uri.as_deref(),
                            );
                            let res = notifier.as_ref().ok_or_else(|| {
                                windows::core::Error::from_hresult(windows::core::HRESULT(-1))
                            }).and_then(|n| {
                                show_xml_toast(
                                    &app_worker,
                                    &aumid_h,
                                    n,
                                    &tokens_worker,
                                    &dedup_worker,
                                    &mut live_toasts,
                                    &mut toast_seq,
                                    &xml,
                                    Some(&group),
                                    Some(&tag),
                                    privacy_gen,
                                )
                            });
                            match res {
                                Ok(Some(_evicted)) => {
                                    let _ = persist_tokens_snapshot(tokens_path.as_deref(), &tokens_worker);
                                }
                                outcome => {
                                    {
                                        let mut map = tokens_worker.lock();
                                        map.remove(&active_token);
                                        if let Some((old_k, old_v)) = prior_entry {
                                            map.insert(old_k, old_v);
                                        }
                                    }
                                    let _ = persist_tokens_snapshot(tokens_path.as_deref(), &tokens_worker);
                                    let Err(err) = outcome else { continue };
                                    tracing::warn!(%err, "native WinRT chat toast failed");
                                    if PRIVACY_GEN.load(Ordering::Acquire) == privacy_gen {
                                        if let Some(notif) = normalize_chat_for_current_privacy(&app_worker, notif) {
                                            notif.show_fallback(&app_worker);
                                        }
                                    }
                                }
                            }
                        }
                        ToastCmd::ShowLocal { notif, local_id, privacy_gen } => {
                            if PRIVACY_GEN.load(Ordering::Acquire) != privacy_gen {
                                continue;
                            }
                            let Some(notif) = normalize_local_for_current_privacy(&app_worker, notif)
                            else {
                                continue;
                            };
                            let xml = build_local_toast_xml(
                                &notif,
                                &local_id,
                                fallback_icon_uri.as_deref(),
                            );
                            let res = notifier.as_ref().ok_or_else(|| {
                                windows::core::Error::from_hresult(windows::core::HRESULT(-1))
                            }).and_then(|n| {
                                show_xml_toast(
                                    &app_worker,
                                    &aumid_h,
                                    n,
                                    &tokens_worker,
                                    &dedup_worker,
                                    &mut live_toasts,
                                    &mut toast_seq,
                                    &xml,
                                    Some("local"),
                                    None,
                                    privacy_gen,
                                )
                            });
                            match res {
                                Ok(Some(true)) => {
                                    let _ = persist_tokens_snapshot(tokens_path.as_deref(), &tokens_worker);
                                }
                                Ok(Some(false) | None) => {}
                                Err(err) => {
                                    tracing::warn!(%err, "native WinRT local toast failed");
                                    if PRIVACY_GEN.load(Ordering::Acquire) != privacy_gen {
                                        continue;
                                    }
                                    let Some(notif) = normalize_local_for_current_privacy(&app_worker, notif) else {
                                        continue;
                                    };
                                    notif.show_fallback(&app_worker);
                                }
                            }
                        }
                        ToastCmd::ClearChat(scope) => {
                            let mut removed = Vec::new();
                            {
                                let mut map = tokens_worker.lock();
                                map.retain(|_, v| {
                                    if scope.contains(&v.slot, v.peer_id, v.topic_id, v.message_id) {
                                        removed.push((v.group.clone(), v.tag.clone()));
                                        false
                                    } else {
                                        true
                                    }
                                });
                            }
                            // A bounded read only removes known tags. Opening a whole
                            // view clears all its groups, including pre-upgrade keys.
                            if scope.max_msg_id.is_some() && removed.is_empty() {
                                continue;
                            }
                            let changed = !removed.is_empty();
                            let history = ro_ok.then(ToastNotificationManager::History).and_then(Result::ok);
                            if scope.max_msg_id.is_some() {
                                for key in removed {
                                    live_toasts.remove(&key);
                                    if let Some(history) = &history {
                                        let _ = history.RemoveGroupedTagWithId(
                                            &HSTRING::from(&key.1),
                                            &HSTRING::from(&key.0),
                                            &aumid_h,
                                        );
                                    }
                                }
                            } else {
                                let mut groups: std::collections::HashSet<_> =
                                    removed.into_iter().map(|(group, _)| group).collect();
                                groups.insert(toast_group_key(&scope.slot, scope.peer_id, scope.topic_id));
                                live_toasts.retain(|(group, _), _| !groups.contains(group));
                                if let Some(history) = history {
                                    for group in groups {
                                        let _ = history.RemoveGroupWithId(&HSTRING::from(&group), &aumid_h);
                                    }
                                }
                            }
                            if changed {
                                let _ = persist_tokens_snapshot(tokens_path.as_deref(), &tokens_worker);
                            }
                        }
                        ToastCmd::ClearTag { group, tag, expected_token } => {
                            let should_clear = if let Some(ref expected) = expected_token {
                                tokens_worker.lock().contains_key(expected)
                            } else {
                                true
                            };
                            if should_clear {
                                if ro_ok {
                                    if let Ok(history) = ToastNotificationManager::History() {
                                        let _ = history.RemoveGroupedTagWithId(
                                            &HSTRING::from(&tag),
                                            &HSTRING::from(&group),
                                            &aumid_h,
                                        );
                                    }
                                }
                                live_toasts.remove(&(group.clone(), tag.clone()));
                                {
                                    let mut map = tokens_worker.lock();
                                    if let Some(ref expected) = expected_token {
                                        map.remove(expected);
                                    } else {
                                        map.retain(|_, v| !(v.group == group && v.tag == tag));
                                    }
                                }
                                let _ = persist_tokens_snapshot(tokens_path.as_deref(), &tokens_worker);
                            }
                        }
                        ToastCmd::ClearAll { min_gen, ack } => {
                            let mut errors: Vec<String> = Vec::new();
                            if ro_ok {
                                match ToastNotificationManager::History() {
                                    Ok(history) => {
                                        if let Err(err) = history.ClearWithId(&aumid_h) {
                                            errors.push(format!("ClearWithId failed: {err}"));
                                        }
                                    }
                                    Err(err) => {
                                        errors.push(format!(
                                            "ToastNotificationManager::History failed: {err}"
                                        ));
                                    }
                                }
                            } else {
                                errors.push("WinRT notification runtime unavailable".to_owned());
                            }
                            live_toasts.clear();
                            tokens_worker.lock().retain(|_, v| v.privacy_gen >= min_gen);
                            if let Err(err) =
                                persist_tokens_snapshot(tokens_path.as_deref(), &tokens_worker)
                            {
                                errors.push(err);
                            }
                            let clear_res = if errors.is_empty() {
                                Ok(())
                            } else {
                                Err(errors.join("; "))
                            };
                            if let Some(tx_ack) = ack {
                                let _ = tx_ack.send(clear_res);
                            }
                        }
                        ToastCmd::Shutdown => {
                            break;
                        }
                    }
                }
            });

        if let Ok(handle) = spawned {
            let _ = SERVICE.set(ToastService {
                tx,
                seq: AtomicU64::new(1),
                worker: Mutex::new(Some(handle)),
            });
        }
    }

    /// Gracefully stops the custom popup window and COM/WinRT notification worker on
    /// application exit so `ComClassRegistration::drop()` revokes `LocalServer32`
    /// cleanly before `RoUninitialize()`.
    pub fn shutdown() {
        crate::notify_window::shutdown();
        if let Some(svc) = SERVICE.get() {
            let _ = svc.tx.send(ToastCmd::Shutdown);
            if let Some(handle) = svc.worker.lock().take() {
                let _ = handle.join();
            }
        }
    }

    pub(super) fn route_toast_cmd<T>(tx: &std::sync::mpsc::Sender<T>, cmd: T) -> Option<T> {
        tx.send(cmd).err().map(|err| err.0)
    }

    pub fn show_chat(app: &AppHandle, alert_epoch: u64, notif: ChatNotification) {
        let _guard = ENQUEUE_LOCK.lock();
        if crate::tray::notification_epoch() != Some(alert_epoch) {
            return;
        }
        let privacy_gen = PRIVACY_GEN.load(Ordering::Acquire);
        let use_custom = app
            .try_state::<crate::tg::Telegram>()
            .is_none_or(|tg| tg.settings.custom_notifications());
        if use_custom {
            crate::notify_window::show_chat(app, alert_epoch, privacy_gen, notif);
            return;
        }
        let Some(svc) = SERVICE.get() else {
            let Some(notif) = normalize_chat_for_current_privacy(app, notif) else {
                return;
            };
            notif.show_fallback(app);
            return;
        };
        let group = toast_group_key(&notif.slot, notif.peer_id, notif.topic_id);
        let tag = format!("m{}", notif.message_id.unsigned_abs());
        let id_num = svc.seq.fetch_add(1, Ordering::Relaxed);
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let token = format!("{id_num:x}_{:x}", ts & 0xffff_ffff);
        if let Some(ToastCmd::ShowChat { notif, .. }) = route_toast_cmd(
            &svc.tx,
            ToastCmd::ShowChat {
                notif,
                token,
                group,
                tag,
                privacy_gen,
            },
        ) {
            if let Some(notif) = normalize_chat_for_current_privacy(app, notif) {
                notif.show_fallback(app);
            }
        }
    }

    pub fn show_local(app: &AppHandle, alert_epoch: u64, notif: LocalNotification) {
        let _guard = ENQUEUE_LOCK.lock();
        if crate::tray::notification_epoch() != Some(alert_epoch) {
            return;
        }
        let privacy_gen = PRIVACY_GEN.load(Ordering::Acquire);
        let use_custom = app
            .try_state::<crate::tg::Telegram>()
            .is_none_or(|tg| tg.settings.custom_notifications());
        if use_custom {
            crate::notify_window::show_local(app, alert_epoch, privacy_gen, notif);
            return;
        }
        let Some(svc) = SERVICE.get() else {
            let Some(notif) = normalize_local_for_current_privacy(app, notif) else {
                return;
            };
            notif.show_fallback(app);
            return;
        };
        let local_id = format!("l{:x}", svc.seq.fetch_add(1, Ordering::Relaxed));
        if let Some(ToastCmd::ShowLocal { notif, .. }) =
            route_toast_cmd(&svc.tx, ToastCmd::ShowLocal { notif, local_id, privacy_gen })
        {
            if let Some(notif) = normalize_local_for_current_privacy(app, notif) {
                notif.show_fallback(app);
            }
        }
    }

    fn queue_clear_chat(slot: &str, peer_id: i64, topic_id: Option<i32>, max_msg_id: Option<i32>) {
        if let Some(svc) = SERVICE.get() {
            let _ = svc.tx.send(ToastCmd::ClearChat(ToastScope {
                slot: slot.to_owned(),
                peer_id,
                topic_id,
                max_msg_id,
            }));
        }
    }

    fn clear_tag_raw(group: &str, tag: &str, expected_token: Option<&str>) {
        if let Some(svc) = SERVICE.get() {
            let _ = svc.tx.send(ToastCmd::ClearTag {
                group: group.to_owned(),
                tag: tag.to_owned(),
                expected_token: expected_token.map(str::to_owned),
            });
        }
    }

    pub fn clear_chat(slot: &str, peer_id: i64, topic_id: Option<i32>) {
        crate::notify_window::clear_chat(slot, peer_id, topic_id);
        queue_clear_chat(slot, peer_id, topic_id, None);
    }

    pub fn clear_chat_up_to(slot: &str, peer_id: i64, topic_id: Option<i32>, max_msg_id: i32) {
        crate::notify_window::clear_chat_up_to(slot, peer_id, topic_id, max_msg_id);
        queue_clear_chat(slot, peer_id, topic_id, Some(max_msg_id));
    }

    pub async fn clear_all_async() -> Result<(), String> {
        let ack_rx = {
            let _guard = ENQUEUE_LOCK.lock();
            let next_gen = PRIVACY_GEN.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
            crate::notify_window::clear_all(next_gen);
            if let Some(svc) = SERVICE.get() {
                let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
                svc.tx
                    .send(ToastCmd::ClearAll {
                        min_gen: next_gen,
                        ack: Some(ack_tx),
                    })
                    .map_err(|_| "notification worker channel disconnected".to_owned())?;
                Some(ack_rx)
            } else {
                None
            }
        };
        if let Some(rx) = ack_rx {
            tokio::time::timeout(Duration::from_secs(2), rx)
                .await
                .map_err(|_| "timed out waiting for Windows notification cleanup".to_owned())?
                .map_err(|_| "notification worker dropped cleanup acknowledgment".to_owned())??;
        } else if let Some(path) = TOKENS_PATH_GLOBAL.get() {
            match tokio::fs::remove_file(path).await {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(format!("failed to remove notification-tokens.json: {err}"));
                }
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tauri::{AppHandle, Manager};

    static PRIVACY_GEN: AtomicU64 = AtomicU64::new(1);

    pub(crate) fn current_privacy_gen() -> u64 {
        PRIVACY_GEN.load(Ordering::Acquire)
    }

    pub(crate) fn normalize_chat_for_current_privacy(
        app: &AppHandle,
        mut notif: ChatNotification,
    ) -> Option<ChatNotification> {
        let Some(tg) = app.try_state::<crate::tg::Telegram>() else {
            return Some(notif);
        };
        if tg.security.is_slot_hidden_now(&notif.slot)
            || tg.security.should_hide_notifications(&notif.slot)
            || tg.settings.snapshot().streamer_mode
            || crate::tray::notification_epoch().is_none()
        {
            return None;
        }
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        notif.silent |= tg.settings.silence_native_sound(false);
        let priv_cfg = tg.settings.privacy_for(&notif.slot);
        let is_spoiler = priv_cfg.spoiler_chat_ids.contains(&notif.peer_id);
        if passcode_locked || is_spoiler {
            notif.redacted = true;
            notif.avatar_path = None;
            notif.can_reply = false;
            notif.allow_mark_read = false;
            notif.title = "project_alpha".to_owned();
            notif.body = if passcode_locked {
                "Новое сообщение (приложение заблокировано)".to_owned()
            } else {
                "Новое сообщение".to_owned()
            };
        } else if priv_cfg.ghost_read {
            notif.allow_mark_read = false;
        }
        Some(notif)
    }

    pub(crate) fn normalize_local_for_current_privacy(
        app: &AppHandle,
        mut notif: LocalNotification,
    ) -> Option<LocalNotification> {
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        let tg = app.try_state::<crate::tg::Telegram>();
        notif.silent |= tg
            .as_deref()
            .is_some_and(|tg| tg.settings.silence_native_sound(false));
        let mut is_spoiler = false;
        if let (Some(tg), Some(slot)) = (tg.as_deref(), notif.slot.as_deref()) {
            if tg.security.is_slot_hidden_now(slot) || tg.security.should_hide_notifications(slot) {
                return None;
            }
            if let Some(peer_id) = notif.peer_id {
                is_spoiler = tg.settings.privacy_for(slot).spoiler_chat_ids.contains(&peer_id);
            }
        }
        if tg.as_deref().is_some_and(|tg| tg.settings.snapshot().streamer_mode)
            || crate::tray::notification_epoch().is_none()
        {
            return None;
        }
        if passcode_locked || is_spoiler {
            notif.title = "project_alpha".to_owned();
            notif.body = if passcode_locked {
                "Новое уведомление (приложение заблокировано)".to_owned()
            } else {
                "Новое сообщение".to_owned()
            };
        }
        Some(notif)
    }

    pub(crate) fn can_execute_chat_action_fields(
        app: &AppHandle,
        tg: &crate::tg::Telegram,
        slot: &str,
        peer_id: i64,
        redacted: bool,
        privacy_gen: u64,
        require_non_ghost: bool,
    ) -> bool {
        if PRIVACY_GEN.load(Ordering::Acquire) != privacy_gen {
            return false;
        }
        let passcode_locked = app
            .try_state::<crate::vault::AppPasscodeStore>()
            .is_some_and(|store| store.is_locked());
        if redacted
            || passcode_locked
            || tg.security.is_slot_hidden_now(slot)
            || tg.security.should_hide_notifications(slot)
            || tg.settings.snapshot().streamer_mode
        {
            return false;
        }
        let priv_cfg = tg.settings.privacy_for(slot);
        if priv_cfg.spoiler_chat_ids.contains(&peer_id) {
            return false;
        }
        if require_non_ghost && priv_cfg.ghost_read {
            return false;
        }
        true
    }

    pub(crate) async fn wait_for_slot_ready_fields(
        app: &AppHandle,
        tg: &crate::tg::Telegram,
        slot: &str,
        peer_id: i64,
        redacted: bool,
        privacy_gen: u64,
        require_non_ghost: bool,
    ) -> SlotReady {
        if !can_execute_chat_action_fields(
            app,
            tg,
            slot,
            peer_id,
            redacted,
            privacy_gen,
            require_non_ghost,
        ) {
            return SlotReady::Denied;
        }
        match tg.handles_for(slot).await {
            Ok(_) => SlotReady::Ready,
            Err(_) => SlotReady::Denied,
        }
    }

    pub fn init(app: &AppHandle) {
        crate::notify_window::init(app);
    }
    pub fn shutdown() {
        crate::notify_window::shutdown();
    }

    pub fn show_chat(app: &AppHandle, alert_epoch: u64, notif: ChatNotification) {
        if crate::tray::notification_epoch() != Some(alert_epoch) {
            return;
        }
        notif.show_fallback(app);
    }

    pub fn show_local(app: &AppHandle, alert_epoch: u64, notif: LocalNotification) {
        if crate::tray::notification_epoch() != Some(alert_epoch) {
            return;
        }
        notif.show_fallback(app);
    }

    pub fn clear_chat(slot: &str, peer_id: i64, topic_id: Option<i32>) {
        crate::notify_window::clear_chat(slot, peer_id, topic_id);
    }
    pub fn clear_chat_up_to(slot: &str, peer_id: i64, topic_id: Option<i32>, max_msg_id: i32) {
        crate::notify_window::clear_chat_up_to(slot, peer_id, topic_id, max_msg_id);
    }
    pub async fn clear_all_async() -> Result<(), String> {
        let next_gen = PRIVACY_GEN.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        crate::notify_window::clear_all(next_gen);
        Ok(())
    }
}

pub use platform::{
    clear_all_async, clear_chat, clear_chat_up_to, init, show_chat, show_local, shutdown,
};
pub(crate) use platform::{
    can_execute_chat_action_fields, current_privacy_gen, normalize_chat_for_current_privacy,
    normalize_local_for_current_privacy, wait_for_slot_ready_fields,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_view_unifies_general_toast_group_without_mixing_topics() {
        let implicit = toast_group_key("111", -7, None);
        let general = toast_group_key("111", -7, Some(crate::forum::GENERAL_TOPIC));
        assert_eq!(implicit, general);
        assert_ne!(implicit, toast_group_key("111", -7, Some(123)));
        assert_ne!(implicit, toast_group_key("111", -9, None));
        assert_ne!(implicit, toast_group_key("222", -7, None));
    }

    #[test]
    fn notification_view_clear_respects_slot_topic_and_read_watermark() {
        let mut scope = ToastScope {
            slot: "111".into(),
            peer_id: -7,
            topic_id: Some(crate::forum::GENERAL_TOPIC),
            max_msg_id: Some(22),
        };
        assert!(scope.contains("111", -7, None, 21));
        assert!(scope.contains("111", -7, Some(crate::forum::GENERAL_TOPIC), 22));
        assert!(!scope.contains("111", -7, None, 23));
        assert!(!scope.contains("222", -7, None, 21));
        assert!(!scope.contains("111", -9, None, 21));
        assert!(!scope.contains("111", -7, Some(8), 21));
        scope.topic_id = None;
        assert!(scope.contains("111", -7, Some(8), 21));
        assert!(!scope.contains("111", -7, Some(8), 23));
        scope.max_msg_id = None;
        assert!(scope.contains("111", -7, Some(8), 23));
    }

    #[test]
    fn xml_escaping_and_control_stripping() {
        assert_eq!(
            escape_xml("A & <B> \"C\" 'D'\u{0007}\nE"),
            "A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos; E"
        );
    }

    #[test]
    fn windows_path_to_file_uri_handles_spaces_and_cyrillic() {
        let p = PathBuf::from(r"\\?\C:\Users\Me\AppData\Аватар 1.jpg");
        let uri = file_path_to_uri(&p).expect("uri");
        assert!(uri.starts_with("file:///C:/Users/Me/AppData/"));
        assert!(uri.contains("%201.jpg"));
        assert!(!uri.contains('\\'));
        assert!(!uri.contains(' '));
    }

    #[test]
    fn notification_sound_avoids_unmuting_on_fallback() {
        assert!(!allow_plugin_notification(true, true));
        assert!(allow_plugin_notification(true, false));
        assert!(allow_plugin_notification(false, false));
        assert!(allow_plugin_notification(false, true));
    }

    #[test]
    fn notification_sound_local_toast_keeps_the_visual_and_honours_mute() {
        let mut local = LocalNotification {
            slot: None, peer_id: None, title: "Alert".into(), body: "Local".into(), silent: true,
        };
        let quiet = build_local_toast_xml(&local, "test", None);
        assert!(quiet.contains(r#"<audio silent="true"/>"#));
        assert!(quiet.contains("Alert"));
        local.silent = false;
        assert!(!build_local_toast_xml(&local, "test", None).contains("<audio"));
    }

    #[test]
    fn build_chat_toast_xml_respects_redaction_and_channel_reply_flags() {
        let normal = ChatNotification {
            slot: "acc1".into(),
            peer_id: 42,
            topic_id: None,
            message_id: 100,
            title: "Алиса <dev>".into(),
            body: "Привет & как дела?".into(),
            attribution: "project_alpha".into(),
            avatar_path: Some(PathBuf::from(r"C:\cache\42_1.jpg")),
            can_reply: true,
            allow_mark_read: true,
            redacted: false,
            silent: false,
        };
        let xml = build_chat_toast_xml(&normal, "tok1", Some("file:///C:/icon.png"));
        assert!(xml.contains(r#"hint-crop="circle""#));
        assert!(xml.contains("Алиса &lt;dev&gt;"));
        assert!(xml.contains("Привет &amp; как дела?"));
        assert!(xml.contains(r#"<input id="reply""#));
        assert!(xml.contains(r#"content="Ответить""#));
        assert!(xml.contains(r#"content="Прочитать""#));
        assert!(!xml.contains(r#"<audio silent="true"/>"#));

        let redacted = ChatNotification {
            redacted: true,
            silent: true,
            ..normal.clone()
        };
        assert_eq!(normal.display_text(), ("Алиса <dev>", "Привет & как дела?"));
        assert_eq!(redacted.display_text(), ("project_alpha", "Новое сообщение"));
        let xml_redacted = build_chat_toast_xml(&redacted, "tok2", Some("file:///C:/icon.png"));
        assert!(!xml_redacted.contains(r#"hint-crop="circle""#));
        assert!(!xml_redacted.contains(r#"<input id="reply""#));
        assert!(!xml_redacted.contains(r#"content="Прочитать""#));
        assert!(xml_redacted.contains(r#"content="Открыть""#));
        assert!(xml_redacted.contains(r#"<audio silent="true"/>"#));

        let channel = ChatNotification {
            can_reply: false,
            ..normal
        };
        let xml_channel = build_chat_toast_xml(&channel, "tok3", None);
        assert!(!xml_channel.contains(r#"<input id="reply""#));
        assert!(xml_channel.contains(r#"content="Прочитать""#));
    }

    #[test]
    fn parse_activation_args_extracts_op_and_id() {
        assert_eq!(
            parse_activation_args("op=reply&id=a1_beef"),
            ("reply".to_owned(), "a1_beef".to_owned())
        );
        assert_eq!(parse_activation_args("op=focus"), ("focus".to_owned(), String::new()));
    }

    #[test]
    fn toast_activation_launch_and_local_server_command_formatting() {
        assert!(is_toast_activation_launch(["project_alpha.exe", "--toast-activated"]));
        assert!(is_toast_activation_launch(["project_alpha.exe", "-Embedding"]));
        assert!(!is_toast_activation_launch(["project_alpha.exe", "--minimized"]));
        let cmd = format_local_server_command(std::path::Path::new(
            r"\\?\C:\Program Files\project alpha\project_alpha.exe",
        ));
        assert_eq!(
            cmd,
            "\"C:\\Program Files\\project alpha\\project_alpha.exe\" --toast-activated"
        );
        let unc = format_local_server_command(std::path::Path::new(
            r"\\?\UNC\fileserver\share\project_alpha.exe",
        ));
        assert_eq!(
            unc,
            "\"\\\\fileserver\\share\\project_alpha.exe\" --toast-activated"
        );
    }

    #[test]
    fn persisted_token_filter_drops_expired_and_caps_newest() {
        let now = 10_000;
        let mk = |tok: &str, created_at_unix: u64| PersistedTokenEntry {
            token: tok.into(),
            slot: "1".into(),
            peer_id: 42,
            topic_id: None,
            message_id: 7,
            group: "g".into(),
            tag: "m7".into(),
            can_reply: true,
            allow_mark_read: true,
            redacted: false,
            created_at_unix,
        };
        let out = filter_unexpired_persisted_tokens(
            vec![mk("expired", 100), mk("old", 9_000), mk("new", 9_900), mk("", 9_950)],
            now,
            1_500,
            1,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].token, "new");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn closed_worker_channel_recovers_notification_for_redacted_fallback() {
        let (tx, rx) = std::sync::mpsc::channel::<ChatNotification>();
        drop(rx);
        let private_notif = ChatNotification {
            slot: "1".into(),
            peer_id: 42,
            topic_id: None,
            message_id: 7,
            title: "Secret Sender".into(),
            body: "Top secret body".into(),
            attribution: String::new(),
            avatar_path: None,
            can_reply: true,
            allow_mark_read: true,
            redacted: true,
            silent: false,
        };
        let recovered = platform::route_toast_cmd(&tx, private_notif)
            .expect("closed worker channel must return payload for fallback");
        assert_eq!(recovered.display_text(), ("project_alpha", "Новое сообщение"));
    }
}

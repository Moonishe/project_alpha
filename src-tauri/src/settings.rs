//! Privacy-related switches (ghost mode, anti-delete), kept beside the keys
//! in `settings.json`.
//!
//! All values default to off: the app behaves like plain Telegram until the
//! user opts into each feature. The whole struct is rewritten on every change;
//! the frontend never sees the file, only the `AppSettings` values.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::error::UiError;

const FILE_NAME: &str = "settings.json";

pub const VAULT_DEEPL_KEY: &str = "translation_deepl_key";
pub const VAULT_LLM_KEYS: &str = "llm_api_keys";
pub const KEEP_SECRET_SENTINEL: &str = "__KEEP__";

fn set_optional_vault_secret(
    vault: &crate::vault::SecretVault,
    key: &str,
    value: Option<&str>,
) -> Result<(), UiError> {
    match value {
        Some(value) => vault.set(key, value),
        None => vault.delete(key).map(|_| ()),
    }
}

fn restore_vault_secrets(
    vault: &crate::vault::SecretVault,
    changes: &[(&str, Option<&str>)],
) -> Result<(), UiError> {
    let mut first_error = None;
    for (key, previous) in changes.iter().rev() {
        match set_optional_vault_secret(vault, key, *previous) {
            Err(error) if first_error.is_none() => first_error = Some(error),
            _ => {}
        }
    }
    first_error.map_or(Ok(()), Err)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct AppSettings {
    /// Process-local order of successful saves, for out-of-order IPC replies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<u32>,
    /// Read messages without sending read receipts to Telegram.
    pub ghost_read: bool,
    /// Never tell the other side that the user is typing.
    pub ghost_typing: bool,
    /// Hide the online status: every send is followed by an offline packet
    /// a second later, closing the window the send itself opened.
    pub ghost_online: bool,
    /// When `ghost_read` is enabled, automatically mark the chat read after
    /// sending an outgoing message there.
    #[serde(default)]
    pub mark_read_after_send: bool,
    /// Per-account Ghost Mode & Spoiler Chats overrides keyed by account slot.
    #[serde(default)]
    pub account_privacy: HashMap<String, AccountPrivacyProfile>,
    /// Keep messages the other side deleted (anti-delete).
    pub save_deleted: bool,
    /// Keep media past its self-destruct timer (TTL).
    pub save_ttl: bool,
    /// Keep chats that were deleted or that the user was kicked from:
    /// they move to the archive instead of vanishing, history readable.
    pub cache_removed_chats: bool,
    /// Strip tracking parameters from links before opening them (AdGuard
    /// URL Tracking Protection filter).
    pub strip_tracking_on_open: bool,
    /// Strip tracking parameters from links inside pasted text.
    pub strip_tracking_on_paste: bool,
    /// Show the original date beside a forwarded message's header.
    pub date_of_forwarded_msg: bool,
    /// Show poll results before voting when the server already sent them
    /// (UI only — never votes on the user's behalf).
    pub show_results_before_voting: bool,
    /// Pin unlimited chats locally: no server RPC, this device only.
    pub unlimited_pins: bool,
    /// Overwrite own text messages briefly before deleting for everyone.
    pub shred_before_delete: bool,
    /// Connect only the active account at startup; the other signed-in
    /// accounts stay lazy (no live connection or update task) and their
    /// unread is swept from SQLite. Opt-in RAM saving: off (the default)
    /// keeps every account fully live so all of them ring from the tray.
    pub lazy_accounts: bool,
    /// Mute newly discovered chats on Telegram after the first complete dialog sync.
    #[serde(default)]
    pub auto_mute_new_chats: bool,
    /// Show seconds in message timestamps.
    pub show_seconds: bool,
    /// Hide incoming messages from peers on Telegram's main block list.
    pub hide_blocked_messages: bool,
    /// Also hide incoming replies that directly quote a blocked sender.
    pub hide_blocked_replies: bool,
    /// A Socks5 proxy every connection goes through, `host:port` (empty:
    /// direct connection).
    pub proxy_url: String,
    /// Custom MTProto `initConnection` device model (empty = grammers default).
    #[serde(default)]
    pub device_model: String,
    /// Custom MTProto `initConnection` system version (empty = grammers default).
    #[serde(default)]
    pub system_version: String,
    /// Custom MTProto `initConnection` app version (empty = crate version).
    #[serde(default)]
    pub app_version: String,
    /// Parallel chunk workers for media downloads/uploads:
    /// 0 = normal (4), 1 = fast (8), 2 = extreme (12).
    #[serde(default)]
    pub download_boost: u8,
    /// Win32 capture protection: 0 = off, 1 = black (WDA_MONITOR), 2 = hidden (WDA_EXCLUDEFROMCAPTURE).
    #[serde(default)]
    pub capture_protection: u8,
    /// Block automatic/background downloads of Windows executable/script extensions.
    #[serde(default = "default_true")]
    pub block_dangerous_auto_download: bool,
    /// Block automatic/background downloads of archive formats (.zip, .7z, .rar, .iso, ...).
    #[serde(default)]
    pub block_archive_auto_download: bool,
    /// Built-in TG WS-Proxy (adapted from tg-ws-proxy-android).
    #[serde(default)]
    pub tg_ws_proxy_enabled: bool,
    /// Optional custom `DC:IP` overrides for TG WS-Proxy (comma/newline separated).
    #[serde(default)]
    pub tg_ws_proxy_dc_map: String,
    /// Multi-proxy list (`SOCKS5`, `MTProto`, `WebProxy`).
    #[serde(default)]
    pub proxies: Vec<crate::net::proxy_store::ProxyEntry>,
    /// Selected proxy ID from `proxies`.
    #[serde(default)]
    pub active_proxy_id: Option<String>,
    /// Master switch for the multi-proxy list.
    #[serde(default)]
    pub proxy_enabled: bool,
    /// Auto-switch to the fastest reachable proxy when connection stalls/fails.
    #[serde(default)]
    pub proxy_rotation_enabled: bool,
    /// Stall timeout (seconds) before triggering proxy auto-rotation (`5..=60`).
    #[serde(default = "default_rotation_timeout")]
    pub proxy_rotation_timeout_sec: u16,
    /// Bypass Telegram proxy without overwriting saved config when system VPN is active.
    #[serde(default)]
    pub bypass_proxy_on_vpn: bool,
    /// IP family strategy: 0 = Auto, 1 = IPv4 only, 2 = IPv6 only.
    #[serde(default)]
    pub ip_strategy: u8,
    /// DNS-over-HTTPS provider: 0 = System, 1 = Auto, 2 = Cloudflare, 3 = Google, 4 = AdGuard, 5 = DNS.SB, 6 = Custom.
    #[serde(default)]
    pub doh_provider: u8,
    /// Custom DoH JSON endpoint URL when `doh_provider == 6`.
    #[serde(default)]
    pub custom_doh_url: String,
    /// URL-based proxy subscriptions (VLESS / Hysteria2 / SOCKS5 / MTProto / WebProxy).
    #[serde(default)]
    pub proxy_subscriptions: Vec<crate::net::subscription::ProxySubscription>,
    /// Separate route for Telegram media/files (`same`, `direct`, `ws`, `proxy`).
    #[serde(default = "default_media_route_mode")]
    pub media_route_mode: String,
    /// Proxy ID used when `media_route_mode == "proxy"`.
    #[serde(default)]
    pub media_proxy_id: Option<String>,
    #[serde(default = "default_translation_provider")]
    pub translation_provider: String,
    #[serde(default = "default_translation_lang")]
    pub translation_target_lang: String,
    #[serde(default = "default_true")]
    pub translation_keep_markdown: bool,
    #[serde(default)]
    pub has_translation_deepl_key: bool,
    #[serde(default, skip_serializing)]
    #[ts(as = "Option<String>", optional)]
    pub translation_deepl_key: String,
    #[serde(default = "default_llm_provider")]
    pub llm_provider: String,
    #[serde(default)]
    pub llm_base_url: String,
    #[serde(default)]
    pub llm_model: String,
    #[serde(default)]
    pub has_llm_api_keys: bool,
    #[serde(default, skip_serializing)]
    #[ts(as = "Option<String>", optional)]
    pub llm_api_keys: String,
    #[serde(default)]
    pub llm_system_prompt: String,
    /// Explicit consent to send drafts to the configured LLM. Never implied by translation settings.
    #[serde(default)]
    pub ai_compose_enabled: bool,
    #[serde(default = "default_llm_temp")]
    pub llm_temperature_tenths: u8,
    #[serde(default)]
    pub auto_translate_chats: Vec<i64>,
    #[serde(default)]
    pub auto_translate_chats_by_slot: std::collections::BTreeMap<String, Vec<i64>>,
    #[serde(default)]
    pub spoiler_chats_by_slot: std::collections::BTreeMap<String, Vec<i64>>,
    #[serde(default)]
    pub disable_link_previews: bool,
    #[serde(default)]
    pub ask_before_sending_sticker: bool,
    #[serde(default)]
    pub ask_before_sending_gif: bool,
    #[serde(default = "default_true")]
    pub voice_noise_suppression: bool,
    #[serde(default = "default_true")]
    pub voice_echo_cancellation: bool,
    #[serde(default = "default_true")]
    pub voice_auto_gain: bool,
    #[serde(default = "default_voice_bitrate")]
    pub voice_bitrate_kbps: u16,
    #[serde(default)]
    pub streamer_mode: bool,
    /// Mirrors the computer-wide mute so tray-only startup also stays quiet.
    #[serde(default, skip_serializing_if = "is_false")]
    #[ts(skip)]
    pub(crate) native_notify_muted: bool,
    #[serde(default)]
    pub ghost_read_on_reply: bool,
    #[serde(default)]
    pub ghost_read_on_react: bool,
    #[serde(default)]
    pub ghost_read_on_voice: bool,
    #[serde(default)]
    pub ghost_stories: bool,
}

fn default_voice_bitrate() -> u16 {
    32
}

fn default_translation_provider() -> String {
    "google".to_owned()
}

fn default_translation_lang() -> String {
    "ru".to_owned()
}

fn default_llm_provider() -> String {
    "openai".to_owned()
}

fn default_llm_temp() -> u8 {
    3
}

#[derive(Clone, Debug, PartialEq, Eq, Default, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct AccountPrivacyProfile {
    pub ghost_read: bool,
    pub ghost_typing: bool,
    pub ghost_online: bool,
    pub mark_read_after_send: bool,
    pub save_deleted: bool,
    pub save_ttl: bool,
    pub cache_removed_chats: bool,
    #[serde(default)]
    pub spoiler_chat_ids: Vec<i64>,
}

/// Partial atomic update for a single account's privacy profile.
/// Only `Some(...)` fields are modified; `None` fields and `spoiler_chat_ids`
/// are preserved from the latest committed state under the settings write lock.
#[derive(Clone, Debug, PartialEq, Eq, Default, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct AccountPrivacyPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ghost_read: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ghost_typing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ghost_online: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mark_read_after_send: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save_deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save_ttl: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cache_removed_chats: Option<bool>,
}

/// Partial atomic update for global default privacy flags.
/// Only `Some(...)` fields are modified under the settings write lock as a single
/// save and revision increment. Per-account overrides (`account_privacy`),
/// `ghost_stories`, `spoiler_chat_ids`, and unrelated `AppSettings` fields are
/// never touched.
#[derive(Clone, Debug, PartialEq, Eq, Default, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct GlobalPrivacyPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ghost_read: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ghost_typing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ghost_online: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mark_read_after_send: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save_deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save_ttl: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cache_removed_chats: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shred_before_delete: Option<bool>,
}

fn default_true() -> bool {
    true
}

fn default_rotation_timeout() -> u16 {
    10
}

fn default_media_route_mode() -> String {
    "same".to_owned()
}

impl Default for AppSettings {
    /// Privacy switches stay off until the user opts in; the display
    /// features ship on (tracking protection only removes junk parameters,
    /// it never changes where a link goes). Local pins stay off: they
    /// change sync semantics, so they are opt-in. Lazy accounts stay off
    /// too: trading live notifications for RAM is a power-user choice.
    fn default() -> Self {
        Self {
            revision: None,
            ghost_read: false,
            ghost_typing: false,
            ghost_online: false,
            mark_read_after_send: false,
            account_privacy: HashMap::new(),
            save_deleted: false,
            save_ttl: false,
            cache_removed_chats: false,
            strip_tracking_on_open: true,
            strip_tracking_on_paste: true,
            date_of_forwarded_msg: true,
            show_results_before_voting: true,
            unlimited_pins: false,
            shred_before_delete: false,
            lazy_accounts: false,
            auto_mute_new_chats: false,
            show_seconds: true,
            hide_blocked_messages: false,
            hide_blocked_replies: false,
            proxy_url: String::new(),
            device_model: String::new(),
            system_version: String::new(),
            app_version: String::new(),
            download_boost: 0,
            capture_protection: 0,
            block_dangerous_auto_download: true,
            block_archive_auto_download: false,
            tg_ws_proxy_enabled: false,
            tg_ws_proxy_dc_map: String::new(),
            proxies: Vec::new(),
            active_proxy_id: None,
            proxy_enabled: false,
            proxy_rotation_enabled: false,
            proxy_rotation_timeout_sec: 10,
            bypass_proxy_on_vpn: false,
            ip_strategy: 0,
            doh_provider: 0,
            custom_doh_url: String::new(),
            proxy_subscriptions: Vec::new(),
            media_route_mode: default_media_route_mode(),
            media_proxy_id: None,
            translation_provider: default_translation_provider(),
            translation_target_lang: default_translation_lang(),
            translation_keep_markdown: true,
            has_translation_deepl_key: false,
            translation_deepl_key: String::new(),
            llm_provider: default_llm_provider(),
            llm_base_url: String::new(),
            llm_model: String::new(),
            has_llm_api_keys: false,
            llm_api_keys: String::new(),
            llm_system_prompt: String::new(),
            ai_compose_enabled: false,
            llm_temperature_tenths: 3,
            auto_translate_chats: Vec::new(),
            auto_translate_chats_by_slot: std::collections::BTreeMap::new(),
            spoiler_chats_by_slot: std::collections::BTreeMap::new(),
            disable_link_previews: false,
            ask_before_sending_sticker: false,
            ask_before_sending_gif: false,
            voice_noise_suppression: true,
            voice_echo_cancellation: true,
            voice_auto_gain: true,
            voice_bitrate_kbps: 32,
            streamer_mode: false,
            native_notify_muted: false,
            ghost_read_on_reply: false,
            ghost_read_on_react: false,
            ghost_read_on_voice: false,
            ghost_stories: false,
        }
    }
}

/// What actually goes into `settings.json`: the switches plus the account to
/// reopen into. `AppSettings` (what the commands return) carries the privacy
/// and display switches plus the proxy URL.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsFile {
    #[serde(flatten)]
    values: AppSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_slot: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    proxy_unresolved: bool,
    #[serde(default = "default_true")]
    custom_notifications: bool,
    // Keep newer top-level preferences on disk only. Flatten AppSettings
    // first so its known fields cannot be replayed over a new user choice.
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsFileRef<'a> {
    #[serde(flatten)]
    values: &'a AppSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_slot: &'a Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    proxy_unresolved: bool,
    custom_notifications: bool,
    #[serde(flatten)]
    extra: &'a serde_json::Map<String, serde_json::Value>,
}

impl Default for SettingsFile {
    fn default() -> Self {
        Self {
            values: AppSettings::default(),
            active_slot: None,
            proxy_unresolved: false,
            custom_notifications: true,
            extra: serde_json::Map::new(),
        }
    }
}

fn is_false(v: &bool) -> bool {
    !*v
}

impl AppSettings {
    /// The key crosses the IPC boundary, where the same switch is spelled
    /// both ways: the file on disk (and so the frontend's `AppSettings`)
    /// says camelCase, while Rust code says snake_case. Both name the same
    /// switch; anything else is `SETTING_UNKNOWN`.
    fn set_value(&mut self, key: &str, value: bool) -> Result<(), UiError> {
        match key {
            "ghost_read" | "ghostRead" => self.ghost_read = value,
            "ghost_typing" | "ghostTyping" => self.ghost_typing = value,
            "ghost_online" | "ghostOnline" => self.ghost_online = value,
            "mark_read_after_send" | "markReadAfterSend" => self.mark_read_after_send = value,
            "save_deleted" | "saveDeleted" => self.save_deleted = value,
            "save_ttl" | "saveTtl" => self.save_ttl = value,
            "cache_removed_chats" | "cacheRemovedChats" => self.cache_removed_chats = value,
            "strip_tracking_on_open" | "stripTrackingOnOpen" => self.strip_tracking_on_open = value,
            "strip_tracking_on_paste" | "stripTrackingOnPaste" => {
                self.strip_tracking_on_paste = value
            }
            "date_of_forwarded_msg" | "dateOfForwardedMsg" => self.date_of_forwarded_msg = value,
            "show_results_before_voting" | "showResultsBeforeVoting" => {
                self.show_results_before_voting = value
            }
            "unlimited_pins" | "unlimitedPins" => self.unlimited_pins = value,
            "shred_before_delete" | "shredBeforeDelete" => self.shred_before_delete = value,
            "lazy_accounts" | "lazyAccounts" => self.lazy_accounts = value,
            "auto_mute_new_chats" | "autoMuteNewChats" => self.auto_mute_new_chats = value,
            "show_seconds" | "showSeconds" => self.show_seconds = value,
            "hide_blocked_messages" | "hideBlockedMessages" => self.hide_blocked_messages = value,
            "hide_blocked_replies" | "hideBlockedReplies" => self.hide_blocked_replies = value,
            "block_dangerous_auto_download" | "blockDangerousAutoDownload" => {
                self.block_dangerous_auto_download = value
            }
            "block_archive_auto_download" | "blockArchiveAutoDownload" => {
                self.block_archive_auto_download = value
            }
            "tg_ws_proxy_enabled" | "tgWsProxyEnabled" => self.tg_ws_proxy_enabled = value,
            "proxy_enabled" | "proxyEnabled" => {
                if value
                    && !self
                        .proxies
                        .iter()
                        .any(|p| self.active_proxy_id.as_deref() == Some(p.id.as_str()))
                {
                    let first = self.proxies.first().ok_or_else(|| {
                        UiError::new("PROXY_UNKNOWN", "add a proxy before enabling it")
                    })?;
                    self.active_proxy_id = Some(first.id.clone());
                }
                self.proxy_enabled = value;
            }
            "proxy_rotation_enabled" | "proxyRotationEnabled" => {
                self.proxy_rotation_enabled = value
            }
            "bypass_proxy_on_vpn" | "bypassProxyOnVpn" => self.bypass_proxy_on_vpn = value,
            "translation_keep_markdown" | "translationKeepMarkdown" => {
                self.translation_keep_markdown = value
            }
            "disable_link_previews" | "disableLinkPreviews" => self.disable_link_previews = value,
            "ai_compose_enabled" | "aiComposeEnabled" => self.ai_compose_enabled = value,
            "ask_before_sending_sticker" | "askBeforeSendingSticker" => {
                self.ask_before_sending_sticker = value
            }
            "ask_before_sending_gif" | "askBeforeSendingGif" => self.ask_before_sending_gif = value,
            "voice_noise_suppression" | "voiceNoiseSuppression" => {
                self.voice_noise_suppression = value
            }
            "voice_echo_cancellation" | "voiceEchoCancellation" => {
                self.voice_echo_cancellation = value
            }
            "voice_auto_gain" | "voiceAutoGain" => self.voice_auto_gain = value,
            "streamer_mode" | "streamerMode" => self.streamer_mode = value,
            "ghost_read_on_reply" | "ghostReadOnReply" => self.ghost_read_on_reply = value,
            "ghost_read_on_react" | "ghostReadOnReact" => self.ghost_read_on_react = value,
            "ghost_read_on_voice" | "ghostReadOnVoice" => self.ghost_read_on_voice = value,
            "ghost_stories" | "ghostStories" => self.ghost_stories = value,
            _ => return Err(UiError::new("SETTING_UNKNOWN", "unknown setting")),
        }
        Ok(())
    }
}

pub struct Settings {
    path: PathBuf,
    /// Read from disk once, then kept here; the file only changes through
    /// this app, so the copy stays valid.
    cached: Mutex<Option<Arc<AppSettings>>>,
    extra: std::sync::OnceLock<serde_json::Map<String, serde_json::Value>>,
    /// Runtime sound choice from the WebView (muted, uses Web Audio).
    notification_sound: Mutex<Option<(bool, bool)>>,
    /// Whether Windows desktop notifications use the custom popup window (`true`)
    /// or fall back to native Windows Toasts (`false`). Persisted in `SettingsFile`.
    custom_notifications: std::sync::atomic::AtomicBool,
    /// The account the app reopens into (multi-account). Persisted in the
    /// file beside the switches; commands never see it.
    active_slot: Mutex<Option<String>>,
    /// `Some(true)` after a corrupt/unreadable file was loaded. A missing
    /// file is a normal first run and leaves connections allowed.
    unavailable: Mutex<Option<bool>>,
    /// Lock-free mirrors populated once `loaded()` completes and updated under `cached`.
    loaded_flag: std::sync::atomic::AtomicBool,
    unavailable_fast: std::sync::atomic::AtomicBool,
    streamer_mode_fast: std::sync::atomic::AtomicBool,
    /// A syntactically corrupt file whose raw text still named a proxy. The
    /// value is unknowable, so unrelated toggles must not lift the block; only
    /// an explicit `set_proxy_url` (even empty) resolves it.
    proxy_unresolved: std::sync::atomic::AtomicBool,
    /// Wakes account workers after a persisted setting changes. Workers use
    /// this to re-check auto-mute policy and network availability immediately.
    auto_mute_wake: tokio::sync::watch::Sender<u64>,
}

impl Settings {
    pub fn new(config_dir: PathBuf) -> Self {
        let (auto_mute_wake, _initial) = tokio::sync::watch::channel(0);
        Self {
            path: config_dir.join(FILE_NAME),
            cached: Mutex::new(None),
            extra: std::sync::OnceLock::new(),
            notification_sound: Mutex::new(None),
            custom_notifications: std::sync::atomic::AtomicBool::new(true),
            active_slot: Mutex::new(None),
            unavailable: Mutex::new(None),
            loaded_flag: std::sync::atomic::AtomicBool::new(false),
            unavailable_fast: std::sync::atomic::AtomicBool::new(true),
            streamer_mode_fast: std::sync::atomic::AtomicBool::new(false),
            proxy_unresolved: std::sync::atomic::AtomicBool::new(false),
            auto_mute_wake,
        }
    }

    pub(crate) fn subscribe_auto_mute_wake(&self) -> tokio::sync::watch::Receiver<u64> {
        self.auto_mute_wake.subscribe()
    }

    pub(crate) fn wake_auto_mute(&self) {
        self.auto_mute_wake.send_modify(|revision| {
            *revision = revision.wrapping_add(1);
        });
    }

    fn loaded<'a>(&self, cached: &'a mut Option<Arc<AppSettings>>) -> &'a Arc<AppSettings> {
        if let Some(current) = cached {
            return current;
        }
        let (mut file, unavailable, proxy_unresolved) = load_with_status(&self.path);
        file.values.revision = None;
        let proxy_unresolved = proxy_unresolved || file.proxy_unresolved;
        let unavailable = unavailable || proxy_unresolved;
        *self
            .unavailable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(unavailable);
        self.unavailable_fast
            .store(unavailable, std::sync::atomic::Ordering::Release);
        self.streamer_mode_fast
            .store(file.values.streamer_mode, std::sync::atomic::Ordering::Release);
        self.proxy_unresolved
            .store(proxy_unresolved, std::sync::atomic::Ordering::Relaxed);
        self.custom_notifications.store(
            file.custom_notifications,
            std::sync::atomic::Ordering::Release,
        );
        *self.slot_lock() = file.active_slot;
        self.extra.get_or_init(|| file.extra);
        let entry = cached.insert(Arc::new(file.values));
        self.loaded_flag
            .store(true, std::sync::atomic::Ordering::Release);
        entry
    }

    // Mutators edit a private copy. Publish a new snapshot only after the file
    // was saved, so an error can never leak partially changed settings.
    fn ensure_loaded_locked(&self, cached: &mut Option<Arc<AppSettings>>) -> AppSettings {
        self.loaded(cached).as_ref().clone()
    }

    /// Cheap immutable view for reads, including across await points. No mutex
    /// guard escapes and readers keep the revision they started with.
    pub(crate) fn snapshot(&self) -> Arc<AppSettings> {
        Arc::clone(self.loaded(&mut self.lock()))
    }

    pub fn get(&self) -> AppSettings {
        self.snapshot().as_ref().clone()
    }

    /// Audio range reads check this between chunks. Lock-free after initial load.
    pub(crate) fn profile_media_allowed(&self) -> bool {
        if !self.loaded_flag.load(std::sync::atomic::Ordering::Acquire) {
            let mut cached = self.lock();
            self.loaded(&mut cached);
        }
        !self
            .streamer_mode_fast
            .load(std::sync::atomic::Ordering::Acquire)
            && !self
                .unavailable_fast
                .load(std::sync::atomic::Ordering::Acquire)
    }

    /// Whether Telegram connections may be opened. A corrupt or unreadable
    /// settings file blocks them instead of silently dropping the user's
    /// proxy and privacy switches and dialing direct. Lock-free after initial load.
    pub fn network_allowed(&self) -> bool {
        if !self.loaded_flag.load(std::sync::atomic::Ordering::Acquire) {
            let mut cached = self.lock();
            self.loaded(&mut cached);
        }
        !self
            .unavailable_fast
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn sync_notification_sound(&self, muted: bool, custom: bool) -> Result<(), UiError> {
        let mut cached = self.lock();
        let current = self.loaded(&mut cached);
        *self
            .notification_sound
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some((muted, custom));
        if current.native_notify_muted == muted {
            return Ok(());
        }
        // Automatic synchronization must not overwrite an unreadable settings file.
        if self
            .unavailable
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or(false)
        {
            return Err(UiError::new(
                "SETTINGS_UNAVAILABLE",
                "notification sound was applied for this session only",
            ));
        }
        let mut current = current.as_ref().clone();
        current.native_notify_muted = muted;
        self.persist(&mut current, cached)
    }

    pub(crate) fn silence_native_sound(&self, web_audio_available: bool) -> bool {
        let mode = *self
            .notification_sound
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match mode {
            Some((muted, custom)) => muted || (custom && web_audio_available),
            None => self.snapshot().native_notify_muted,
        }
    }

    pub(crate) fn custom_notifications(&self) -> bool {
        let mut cached = self.lock();
        self.loaded(&mut cached);
        self.custom_notifications
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn set_custom_notifications(&self, enabled: bool) -> Result<(), UiError> {
        let mut cached = self.lock();
        let current = self.loaded(&mut cached);
        let prev = self
            .custom_notifications
            .swap(enabled, std::sync::atomic::Ordering::AcqRel);
        if prev == enabled {
            return Ok(());
        }
        // Automatic synchronization must not overwrite an unreadable settings file.
        if self
            .unavailable
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or(false)
        {
            return Err(UiError::new(
                "SETTINGS_UNAVAILABLE",
                "custom notifications preference was applied for this session only",
            ));
        }
        let unresolved = self
            .proxy_unresolved
            .load(std::sync::atomic::Ordering::Relaxed);
        let res = if current.revision.is_some() {
            let mut clean = current.as_ref().clone();
            clean.revision = None;
            self.save_with_unresolved(&clean, &self.slot_lock(), unresolved)
        } else {
            self.save_with_unresolved(current.as_ref(), &self.slot_lock(), unresolved)
        };
        if let Err(err) = res {
            self.custom_notifications
                .store(prev, std::sync::atomic::Ordering::Release);
            return Err(err);
        }
        Ok(())
    }

    pub fn set(&self, key: &str, value: bool) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.set_value(key, value)?;
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// Atomically applies only the `Some(...)` privacy fields of `patch` to the
    /// global default settings under the write lock with a single save and
    /// revision bump. Per-account overrides, `ghost_stories`, per-chat spoiler
    /// exceptions, and unrelated settings are preserved untouched.
    pub fn patch_global_privacy(
        &self,
        patch: GlobalPrivacyPatch,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let mut touched = false;
        for (key, value) in [
            ("ghostRead", patch.ghost_read),
            ("ghostTyping", patch.ghost_typing),
            ("ghostOnline", patch.ghost_online),
            ("markReadAfterSend", patch.mark_read_after_send),
            ("saveDeleted", patch.save_deleted),
            ("saveTtl", patch.save_ttl),
            ("cacheRemovedChats", patch.cache_removed_chats),
            ("shredBeforeDelete", patch.shred_before_delete),
        ] {
            if let Some(v) = value {
                current.set_value(key, v)?;
                touched = true;
            }
        }
        if touched {
            self.persist(&mut current, cached)?;
        }
        Ok(current)
    }

    /// Sets the proxy URL. An empty value clears the proxy; a malformed one
    /// is rejected (nothing is written).
    pub fn set_proxy_url(&self, url: &str) -> Result<AppSettings, UiError> {
        let url = url.trim();
        // Store the normalized form, so `proxy_url()` and the file agree.
        let normalized = if url.is_empty() {
            String::new()
        } else {
            parse_proxy_url(url).ok_or_else(|| {
                UiError::new("PROXY_INVALID", "expected socks5://host:port or host:port")
            })?
        };
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.proxy_url = normalized;
        self.persist_resolved(&mut current, cached)?;
        Ok(current)
    }

    /// The proxy Telegram connections dial through, ready for
    /// `ConnectionParams`: `socks5://host:port` or empty.
    pub fn proxy_url(&self) -> String {
        parse_proxy_url(&self.snapshot().proxy_url).unwrap_or_default()
    }

    /// Sets custom MTProto `initConnection` fingerprint strings (empty clears
    /// back to defaults). Values are trimmed and clamped to 128 characters.
    pub fn set_device_fingerprint(
        &self,
        device_model: &str,
        system_version: &str,
        app_version: &str,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.device_model = sanitize_fingerprint(device_model);
        current.system_version = sanitize_fingerprint(system_version);
        current.app_version = sanitize_fingerprint(app_version);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// Sets the parallel media transfer speed boost level (0 = 4w, 1 = 8w, 2 = 12w).
    pub fn set_download_boost(&self, level: u8) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.download_boost = level.min(2);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// Sets Windows screen-capture protection mode (0 = off, 1 = black, 2 = hidden).
    pub fn set_capture_protection(&self, mode: u8) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.capture_protection = mode.min(2);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn save_proxy(
        &self,
        entry: crate::net::proxy_store::ProxyEntry,
    ) -> Result<AppSettings, UiError> {
        if matches!(entry.kind, crate::net::proxy_store::ProxyKind::Vless) {
            if let Err(reason) = crate::net::proxy_store::validate_vless_entry(&entry) {
                return Err(UiError::new("PROXY_INVALID", reason));
            }
        }
        let normalized = entry
            .normalized()
            .ok_or_else(|| UiError::new("PROXY_INVALID", "invalid proxy configuration"))?;
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        if let Some(slot) = current.proxies.iter_mut().find(|p| p.id == normalized.id) {
            *slot = normalized.clone();
        } else {
            current.proxies.push(normalized.clone());
        }
        if current.active_proxy_id.is_none() {
            current.active_proxy_id = Some(normalized.id);
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    fn reconcile_media_proxy(current: &mut AppSettings) {
        if let Some(ref media_id) = current.media_proxy_id {
            if !current.proxies.iter().any(|p| &p.id == media_id) {
                current.media_proxy_id = None;
                if current.media_route_mode == "proxy" {
                    current.media_route_mode = "same".to_owned();
                }
            }
        }
    }

    pub(crate) fn apply_delete_proxy(current: &mut AppSettings, id: &str) {
        current.proxies.retain(|p| p.id != id);
        Self::reconcile_media_proxy(current);
        if current.active_proxy_id.as_deref() == Some(id) {
            current.active_proxy_id = current.proxies.first().map(|p| p.id.clone());
            if current.active_proxy_id.is_none() {
                current.proxy_enabled = false;
            }
        }
    }

    pub fn delete_proxy(&self, id: &str) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        Self::apply_delete_proxy(&mut current, id);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn import_proxies(&self, raw: &str) -> Result<(AppSettings, usize), UiError> {
        let imported = crate::net::proxy_store::parse_proxy_links(raw);
        if imported.is_empty() {
            // Surface an explicit VLESS validation reason when a VLESS link was pasted (#061).
            for tok in raw.split_whitespace() {
                if let Ok(parsed) = url::Url::parse(tok.trim()) {
                    if parsed.scheme().eq_ignore_ascii_case("vless") {
                        let mut transport = "tcp".to_owned();
                        let mut security = "tls".to_owned();
                        let mut flow = String::new();
                        for (k, v) in parsed.query_pairs() {
                            match k.as_ref() {
                                "type" => transport = v.to_ascii_lowercase(),
                                "security" => security = v.to_ascii_lowercase(),
                                "flow" => flow = v.into_owned(),
                                _ => {}
                            }
                        }
                        let probe = crate::net::proxy_store::ProxyEntry {
                            kind: crate::net::proxy_store::ProxyKind::Vless,
                            secret: parsed.username().to_owned(),
                            transport,
                            security,
                            flow,
                            ..crate::net::proxy_store::ProxyEntry::default()
                        };
                        if let Err(reason) = crate::net::proxy_store::validate_vless_entry(&probe) {
                            return Err(UiError::new("PROXY_INVALID", reason));
                        }
                    }
                }
            }
            return Err(UiError::new(
                "PROXY_INVALID",
                "no supported proxy links found",
            ));
        }
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let mut added = 0usize;
        for entry in imported {
            if !current.proxies.iter().any(|p| p.id == entry.id) {
                current.proxies.push(entry);
                added += 1;
            }
        }
        if current.active_proxy_id.is_none() {
            current.active_proxy_id = current.proxies.first().map(|p| p.id.clone());
        }
        self.persist(&mut current, cached)?;
        Ok((current, added))
    }

    pub fn select_proxy(&self, id: Option<&str>) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let has_selected_proxy = match id {
            Some(target) => {
                let Some(entry) = current.proxies.iter().find(|p| p.id == target) else {
                    return Err(UiError::new("PROXY_UNKNOWN", "proxy entry not found"));
                };
                let is_enabled = entry.enabled;
                current.active_proxy_id = Some(target.to_owned());
                current.proxy_enabled = true;
                is_enabled
            }
            None => {
                current.proxy_enabled = false;
                false
            }
        };
        if has_selected_proxy {
            self.persist_resolved(&mut current, cached)?;
        } else {
            self.persist(&mut current, cached)?;
        }
        Ok(current)
    }

    pub fn set_proxy_enabled(&self, enabled: bool) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.proxy_enabled = enabled;
        let has_active_proxy = enabled
            && current
                .active_proxy_id
                .as_deref()
                .is_some_and(|id| current.proxies.iter().any(|p| p.id == id && p.enabled));
        if has_active_proxy {
            self.persist_resolved(&mut current, cached)?;
        } else {
            self.persist(&mut current, cached)?;
        }
        Ok(current)
    }

    pub fn update_proxy_pings(
        &self,
        results: &[(String, Option<i32>, i64)],
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        for (id, ping, ts) in results {
            if let Some(entry) = current.proxies.iter_mut().find(|p| &p.id == id) {
                // Allow same-second re-pings (`>=`) so rapid manual re-checks are never dropped (#092).
                if entry.last_checked_at.is_none_or(|previous| *ts >= previous) {
                    entry.last_ping_ms = *ping;
                    entry.last_checked_at = Some(*ts);
                }
            }
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn set_tg_ws_proxy(&self, enabled: bool, dc_map: &str) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.tg_ws_proxy_enabled = enabled;
        if dc_map.len() > 16 * 1024 {
            return Err(UiError::new("PROXY_INVALID", "DC map exceeds 16 KiB"));
        }
        current.tg_ws_proxy_dc_map = dc_map
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn set_net_advanced(
        &self,
        doh_provider: u8,
        custom_doh_url: &str,
        ip_strategy: u8,
        bypass_proxy_on_vpn: bool,
        proxy_rotation_enabled: bool,
        proxy_rotation_timeout_sec: u16,
    ) -> Result<AppSettings, UiError> {
        let doh_provider = doh_provider.min(6);
        let custom_doh = if doh_provider == 6 {
            crate::net::doh::canonicalize_custom_doh_url(custom_doh_url)?
        } else {
            let trimmed = custom_doh_url.trim();
            if trimmed.is_empty() {
                String::new()
            } else {
                crate::net::doh::canonicalize_custom_doh_url(trimmed)
                    .unwrap_or_else(|_| trimmed.to_owned())
            }
        };
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.doh_provider = doh_provider;
        current.custom_doh_url = custom_doh;
        current.ip_strategy = ip_strategy.min(2);
        current.bypass_proxy_on_vpn = bypass_proxy_on_vpn;
        current.proxy_rotation_enabled = proxy_rotation_enabled;
        current.proxy_rotation_timeout_sec = proxy_rotation_timeout_sec.clamp(5, 60);
        self.persist(&mut current, cached)?;
        crate::net::doh::clear_cache();
        Ok(current)
    }

    pub fn save_subscription(
        &self,
        sub: crate::net::subscription::ProxySubscription,
    ) -> Result<AppSettings, UiError> {
        let normalized = sub.normalized()?;
        let norm_url = url::Url::parse(&normalized.url)
            .map(|u| u.to_string())
            .unwrap_or_else(|_| normalized.url.clone());
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        if let Some(slot) = current.proxy_subscriptions.iter_mut().find(|s| {
            s.id == normalized.id
                || url::Url::parse(&s.url)
                    .map(|u| u.to_string())
                    .unwrap_or_else(|_| s.url.clone())
                    == norm_url
        }) {
            slot.name = normalized.name;
            slot.url = normalized.url;
            slot.user_agent = normalized.user_agent;
            slot.send_hwid = normalized.send_hwid;
            slot.auto_update_hours = normalized.auto_update_hours;
        } else {
            current.proxy_subscriptions.push(normalized);
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn delete_subscription(&self, id: &str) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.proxy_subscriptions.retain(|s| s.id != id);
        current
            .proxies
            .retain(|p| p.subscription_id.as_deref() != Some(id));
        if let Some(ref active) = current.active_proxy_id {
            if !current.proxies.iter().any(|p| &p.id == active) {
                current.active_proxy_id = current.proxies.first().map(|p| p.id.clone());
                if current.active_proxy_id.is_none() {
                    current.proxy_enabled = false;
                }
            }
        }
        Self::reconcile_media_proxy(&mut current);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn apply_subscription_refresh(
        &self,
        sub_id: &str,
        result: Result<crate::net::subscription::SubscriptionFetchResult, String>,
    ) -> Result<AppSettings, UiError> {
        self.apply_subscription_refresh_checked(sub_id, None, result)
    }

    /// Applies a subscription refresh result, verifying the subscription URL has not been
    /// edited since fetch started, namespacing entry IDs per subscription to prevent duplicate
    /// keys across sources (#062), and enforcing the active-proxy / proxy_enabled invariant.
    pub fn apply_subscription_refresh_checked(
        &self,
        sub_id: &str,
        expected_url: Option<&str>,
        result: Result<crate::net::subscription::SubscriptionFetchResult, String>,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let Some(existing_sub) = current
            .proxy_subscriptions
            .iter()
            .find(|sub| sub.id == sub_id)
        else {
            return Ok(current);
        };
        if let Some(url) = expected_url {
            if existing_sub.url != url {
                // Subscription URL changed while this fetch was in flight; discard stale result.
                return Ok(current);
            }
        }
        match result {
            Ok(res) => {
                current
                    .proxies
                    .retain(|p| p.subscription_id.as_deref() != Some(sub_id));
                // Namespace each subscription entry's ID by `sub_id` and deduplicate within the
                // subscription so identical nodes from two subscriptions never share a key (#062).
                let mut seen_ids: std::collections::HashSet<String> =
                    current.proxies.iter().map(|p| p.id.clone()).collect();
                let mut unique_entries = Vec::with_capacity(res.entries.len());
                let prefix = format!("{sub_id}:");
                for mut entry in res.entries {
                    entry.subscription_id = Some(sub_id.to_owned());
                    if !entry.id.starts_with(&prefix) {
                        entry.id = format!("{prefix}{}", entry.id);
                    }
                    if seen_ids.insert(entry.id.clone()) {
                        unique_entries.push(entry);
                    }
                }
                let count = unique_entries.len() as u32;
                current.proxies.extend(unique_entries);
                if let Some(sub) = current
                    .proxy_subscriptions
                    .iter_mut()
                    .find(|s| s.id == sub_id)
                {
                    if let Some(title) = res.profile_title {
                        if !title.is_empty()
                            && sub.name
                                == url::Url::parse(&sub.url)
                                    .ok()
                                    .and_then(|u| u.host_str().map(str::to_owned))
                                    .unwrap_or_default()
                        {
                            sub.name = title;
                        }
                    }
                    sub.last_updated_at = Some(res.fetched_at);
                    sub.last_error.clear();
                    sub.upload_bytes = res.upload_bytes;
                    sub.download_bytes = res.download_bytes;
                    sub.total_bytes = res.total_bytes;
                    sub.expire_at = res.expire_at;
                    sub.node_count = count;
                }
                if let Some(ref active) = current.active_proxy_id {
                    if !current.proxies.iter().any(|p| &p.id == active) {
                        current.active_proxy_id = current.proxies.first().map(|p| p.id.clone());
                    }
                } else {
                    current.active_proxy_id = current.proxies.first().map(|p| p.id.clone());
                }
                if current.active_proxy_id.is_none() {
                    current.proxy_enabled = false;
                }
                Self::reconcile_media_proxy(&mut current);
            }
            Err(msg) => {
                if let Some(sub) = current
                    .proxy_subscriptions
                    .iter_mut()
                    .find(|s| s.id == sub_id)
                {
                    sub.last_error = msg;
                }
            }
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn set_media_route(
        &self,
        mode: &str,
        proxy_id: Option<&str>,
    ) -> Result<AppSettings, UiError> {
        let normalized_mode = match mode.trim() {
            "direct" | "ws" | "proxy" => mode.trim().to_owned(),
            "tgWsProxy" => "ws".to_owned(),
            _ => "same".to_owned(),
        };
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        if normalized_mode == "proxy" {
            let Some(pid) = proxy_id.map(str::trim).filter(|s| !s.is_empty()) else {
                return Err(UiError::new(
                    "PROXY_UNKNOWN",
                    "select a proxy for media route",
                ));
            };
            if !current.proxies.iter().any(|p| p.id == pid) {
                return Err(UiError::new("PROXY_UNKNOWN", "media proxy entry not found"));
            }
            current.media_proxy_id = Some(pid.to_owned());
        } else {
            current.media_proxy_id = proxy_id.map(|s| s.to_owned()).filter(|s| !s.is_empty());
        }
        current.media_route_mode = normalized_mode;
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn privacy_for(&self, slot: &str) -> AccountPrivacyProfile {
        Self::effective_profile(&self.snapshot(), slot)
    }

    fn effective_profile(current: &AppSettings, slot: &str) -> AccountPrivacyProfile {
        let mut profile = if let Some(profile) = current.account_privacy.get(slot) {
            profile.clone()
        } else {
            AccountPrivacyProfile {
                ghost_read: current.ghost_read,
                ghost_typing: current.ghost_typing,
                ghost_online: current.ghost_online,
                mark_read_after_send: current.mark_read_after_send,
                save_deleted: current.save_deleted,
                save_ttl: current.save_ttl,
                cache_removed_chats: current.cache_removed_chats,
                spoiler_chat_ids: Vec::new(),
            }
        };
        if let Some(extra) = current.spoiler_chats_by_slot.get(slot) {
            profile.spoiler_chat_ids.extend_from_slice(extra);
            profile.spoiler_chat_ids.sort_unstable();
            profile.spoiler_chat_ids.dedup();
        }
        profile
    }

    pub fn set_account_privacy(
        &self,
        slot: &str,
        mut profile: AccountPrivacyProfile,
        field: Option<&str>,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        // A settings checkbox owns one flag. The rest of its snapshot may
        // predate a quick toggle or a change to the per-chat spoiler list.
        if let Some(field) = field {
            let mut latest = Self::effective_profile(&current, slot);
            match field {
                "ghostRead" => latest.ghost_read = profile.ghost_read,
                "ghostTyping" => latest.ghost_typing = profile.ghost_typing,
                "ghostOnline" => latest.ghost_online = profile.ghost_online,
                "markReadAfterSend" => latest.mark_read_after_send = profile.mark_read_after_send,
                "saveDeleted" => latest.save_deleted = profile.save_deleted,
                "saveTtl" => latest.save_ttl = profile.save_ttl,
                "cacheRemovedChats" => latest.cache_removed_chats = profile.cache_removed_chats,
                _ => return Err(UiError::new("SETTING_UNKNOWN", "unknown account setting")),
            }
            profile = latest;
            current.spoiler_chats_by_slot.remove(slot);
        } else {
            if let Some(by_slot) = current.spoiler_chats_by_slot.remove(slot) {
                profile.spoiler_chat_ids.extend(by_slot);
            }
            profile.spoiler_chat_ids.sort_unstable();
            profile.spoiler_chat_ids.dedup();
        }
        current.account_privacy.insert(slot.to_owned(), profile);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// Atomically applies only the `Some(...)` boolean fields of `patch` to
    /// `slot`'s effective privacy profile under the settings write lock.
    /// Unmentioned fields and per-chat spoiler exceptions are preserved.
    pub fn patch_account_privacy(
        &self,
        slot: &str,
        patch: AccountPrivacyPatch,
    ) -> Result<AppSettings, UiError> {
        crate::tg::validate_slot(slot)?;
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let mut profile = Self::effective_profile(&current, slot);
        if let Some(v) = patch.ghost_read {
            profile.ghost_read = v;
        }
        if let Some(v) = patch.ghost_typing {
            profile.ghost_typing = v;
        }
        if let Some(v) = patch.ghost_online {
            profile.ghost_online = v;
        }
        if let Some(v) = patch.mark_read_after_send {
            profile.mark_read_after_send = v;
        }
        if let Some(v) = patch.save_deleted {
            profile.save_deleted = v;
        }
        if let Some(v) = patch.save_ttl {
            profile.save_ttl = v;
        }
        if let Some(v) = patch.cache_removed_chats {
            profile.cache_removed_chats = v;
        }
        current.spoiler_chats_by_slot.remove(slot);
        current.account_privacy.insert(slot.to_owned(), profile);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// The quick switch must read and modify the same committed profile, even
    /// when the user clicks twice or edits another preference concurrently.
    pub fn toggle_account_ghost(&self, slot: &str) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let mut profile = Self::effective_profile(&current, slot);
        let enabled = !(profile.ghost_read || profile.ghost_typing || profile.ghost_online);
        profile.ghost_read = enabled;
        profile.ghost_typing = enabled;
        profile.ghost_online = enabled;
        current.spoiler_chats_by_slot.remove(slot);
        current.account_privacy.insert(slot.to_owned(), profile);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// Reset only the profile overrides. Older files may have per-chat
    /// spoilers embedded in the profile, alongside the separate map.
    pub fn clear_account_privacy(&self, slot: &str) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let spoilers = Self::effective_profile(&current, slot).spoiler_chat_ids;
        current.account_privacy.remove(slot);
        if !spoilers.is_empty() {
            current
                .spoiler_chats_by_slot
                .insert(slot.to_owned(), spoilers);
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// Forget all per-slot choices on account deletion or logout.
    pub fn forget_account_settings(&self, slot: &str) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.account_privacy.remove(slot);
        current.auto_translate_chats_by_slot.remove(slot);
        current.spoiler_chats_by_slot.remove(slot);
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn toggle_spoiler_chat(
        &self,
        slot: &str,
        peer_id: i64,
        enabled: bool,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let entry = current
            .spoiler_chats_by_slot
            .entry(slot.to_owned())
            .or_default();
        if enabled {
            if !entry.contains(&peer_id) {
                entry.push(peer_id);
            }
        } else {
            entry.retain(|&id| id != peer_id);
            if entry.is_empty() {
                current.spoiler_chats_by_slot.remove(slot);
            }
            if let Some(legacy) = current.account_privacy.get_mut(slot) {
                legacy.spoiler_chat_ids.retain(|&id| id != peer_id);
            }
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    /// One-time migration moving legacy plaintext DeepL / LLM keys from `settings.json`
    /// into `SecretVault` and scrubbing them from disk.
    pub fn migrate_secrets_to_vault(
        &self,
        vault: &crate::vault::SecretVault,
    ) -> Result<bool, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        let mut migrated = false;

        let deepl = current.translation_deepl_key.trim().to_owned();
        if !deepl.is_empty() {
            let existing = vault.get(VAULT_DEEPL_KEY)?;
            if !existing.as_deref().is_some_and(|value| !value.trim().is_empty()) {
                vault.set(VAULT_DEEPL_KEY, &deepl)?;
            }
            current.has_translation_deepl_key = true;
            current.translation_deepl_key.clear();
            migrated = true;
        }
        let llm = current.llm_api_keys.trim().to_owned();
        if !llm.is_empty() {
            let existing = vault.get(VAULT_LLM_KEYS)?;
            if !existing.as_deref().is_some_and(|value| !value.trim().is_empty()) {
                vault.set(VAULT_LLM_KEYS, &llm)?;
            }
            current.has_llm_api_keys = true;
            current.llm_api_keys.clear();
            migrated = true;
        }
        if migrated {
            self.persist(&mut current, cached)?;
        }
        Ok(migrated)
    }

    /// Reads destination settings and their credentials as one coherent
    /// snapshot. The settings lock is held through the vault reads so a
    /// settings update cannot pair an old provider/endpoint with a new key.
    pub fn translation_settings_with_vault(
        &self,
        vault: &crate::vault::SecretVault,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let settings = self.ensure_loaded_locked(&mut cached);
        Self::hydrate_translation_secrets(settings, vault)
    }

    /// Like `translation_settings_with_vault`, but checks the AI opt-in from
    /// the same locked snapshot before reading any credential from the vault.
    pub fn ai_compose_settings_with_vault(
        &self,
        vault: &crate::vault::SecretVault,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let settings = self.ensure_loaded_locked(&mut cached);
        if !settings.ai_compose_enabled {
            return Err(UiError::new("AI_DISABLED", "AI-редактура отключена"));
        }
        Self::hydrate_translation_secrets(settings, vault)
    }

    /// Populates an in-memory settings copy with DeepL/LLM keys without
    /// writing plaintext secrets to settings.json or IPC responses.
    fn hydrate_translation_secrets(
        mut settings: AppSettings,
        vault: &crate::vault::SecretVault,
    ) -> Result<AppSettings, UiError> {
        if let Some(deepl) = vault.get(VAULT_DEEPL_KEY)? {
            if !deepl.trim().is_empty() {
                settings.has_translation_deepl_key = true;
                if settings.translation_deepl_key.trim().is_empty() {
                    settings.translation_deepl_key = deepl;
                }
            }
        }
        if let Some(llm) = vault.get(VAULT_LLM_KEYS)? {
            if !llm.trim().is_empty() {
                settings.has_llm_api_keys = true;
                if settings.llm_api_keys.trim().is_empty() {
                    settings.llm_api_keys = llm;
                }
            }
        }
        Ok(settings)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_translation_settings_with_vault(
        &self,
        vault: &crate::vault::SecretVault,
        translation_provider: &str,
        translation_target_lang: &str,
        translation_keep_markdown: bool,
        translation_deepl_key: &str,
        llm_provider: &str,
        llm_base_url: &str,
        llm_model: &str,
        llm_api_keys: &str,
        llm_system_prompt: &str,
        llm_temperature_tenths: u8,
    ) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.translation_provider =
            match translation_provider.trim().to_ascii_lowercase().as_str() {
                "telegram" | "google" | "yandex" | "microsoft" | "deepl" | "llm" => {
                    translation_provider.trim().to_ascii_lowercase()
                }
                _ => "google".to_owned(),
            };
        let lang = translation_target_lang.trim().to_ascii_lowercase();
        current.translation_target_lang = if lang.is_empty() {
            "ru".to_owned()
        } else {
            lang
        };
        current.translation_keep_markdown = translation_keep_markdown;

        let existing_deepl = vault.get(VAULT_DEEPL_KEY)?;
        let existing_llm = vault.get(VAULT_LLM_KEYS)?;
        let deepl_in = translation_deepl_key.trim();
        let next_deepl = if deepl_in == KEEP_SECRET_SENTINEL {
            existing_deepl.clone().filter(|value| !value.is_empty())
        } else if deepl_in.is_empty() {
            None
        } else {
            Some(deepl_in.to_owned())
        };
        current.has_translation_deepl_key = next_deepl.is_some();
        current.translation_deepl_key.clear();

        let llm_provider = match llm_provider.trim().to_ascii_lowercase().as_str() {
            "openai" | "gemini" | "groq" | "deepseek" | "openrouter" | "custom" => {
                llm_provider.trim().to_ascii_lowercase()
            }
            _ => "openai".to_owned(),
        };
        crate::translate::validate_llm_config(&llm_provider, llm_base_url, llm_model)?;
        let endpoint_changed = llm_provider == "custom"
            && current.llm_base_url.trim() != llm_base_url.trim()
            && match (
                url::Url::parse(current.llm_base_url.trim()),
                url::Url::parse(llm_base_url.trim()),
            ) {
                (Ok(old), Ok(new)) => old != new,
                _ => true,
            };
        let key_destination_changed = llm_provider != current.llm_provider || endpoint_changed;
        let llm_in = llm_api_keys.trim();
        let same_nonempty_key = existing_llm
            .as_deref()
            .is_some_and(|key| !key.trim().is_empty())
            && (llm_in == KEEP_SECRET_SENTINEL
                || existing_llm.as_deref().is_some_and(|key| llm_in == key.trim()));
        current.llm_provider = llm_provider;
        current.llm_base_url = llm_base_url.trim().to_owned();
        current.llm_model = llm_model.trim().to_owned();
        let next_llm = if key_destination_changed && same_nonempty_key {
            None
        } else if llm_in == KEEP_SECRET_SENTINEL {
            existing_llm.clone().filter(|value| !value.is_empty())
        } else if llm_in.is_empty() {
            None
        } else {
            Some(llm_in.to_owned())
        };
        current.has_llm_api_keys = next_llm.is_some();
        current.llm_api_keys.clear();

        current.llm_system_prompt = llm_system_prompt.trim().to_owned();
        current.llm_temperature_tenths = llm_temperature_tenths.min(20);

        // Validate the whole settings request before touching either secret.
        // Vault reads above are fallible too; a corrupt or unreadable vault
        // must never be treated as an empty vault and silently overwrite keys.
        let secret_changes = [
            (
                VAULT_DEEPL_KEY,
                existing_deepl.as_deref(),
                next_deepl.as_deref(),
            ),
            (VAULT_LLM_KEYS, existing_llm.as_deref(), next_llm.as_deref()),
        ];
        let mut attempted_changes = Vec::new();
        for (key, previous, next) in secret_changes {
            if previous == next {
                continue;
            }
            // Include the current operation before calling into the vault:
            // an I/O error can happen after the atomic rename has succeeded.
            attempted_changes.push((key, previous));
            if let Err(error) = set_optional_vault_secret(vault, key, next) {
                if restore_vault_secrets(vault, &attempted_changes).is_err() {
                    return Err(UiError::new(
                        "VAULT_ROLLBACK_FAILED",
                        "Could not restore translation secrets after a vault write failed",
                    ));
                }
                return Err(error);
            }
        }

        if let Err(error) = self.persist(&mut current, cached) {
            if restore_vault_secrets(vault, &attempted_changes).is_err() {
                return Err(UiError::new(
                    "VAULT_ROLLBACK_FAILED",
                    "Could not restore translation secrets after settings could not be saved",
                ));
            }
            return Err(error);
        }
        Ok(current)
    }

    pub fn toggle_auto_translate_chat(
        &self,
        slot: &str,
        peer_id: i64,
        enabled: bool,
    ) -> Result<AppSettings, UiError> {
        let slot = slot.trim();
        if slot.is_empty() {
            return Err(UiError::new("INVALID_SLOT", "account slot is required"));
        }
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.auto_translate_chats.retain(|&id| id != peer_id);
        let list = current
            .auto_translate_chats_by_slot
            .entry(slot.to_owned())
            .or_default();
        if enabled {
            if !list.contains(&peer_id) {
                list.push(peer_id);
            }
        } else {
            list.retain(|&id| id != peer_id);
            if list.is_empty() {
                current.auto_translate_chats_by_slot.remove(slot);
            }
        }
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    pub fn set_voice_bitrate(&self, kbps: u16) -> Result<AppSettings, UiError> {
        let mut cached = self.lock();
        let mut current = self.ensure_loaded_locked(&mut cached);
        current.voice_bitrate_kbps = match kbps {
            16 | 24 | 32 | 48 | 64 => kbps,
            _ => kbps.clamp(16, 64),
        };
        self.persist(&mut current, cached)?;
        Ok(current)
    }

    fn save_with_unresolved(
        &self,
        values: &AppSettings,
        active_slot: &Option<String>,
        proxy_unresolved: bool,
    ) -> Result<(), UiError> {
        let path = &self.path;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let empty_extra = serde_json::Map::new();
        let file = SettingsFileRef {
            values,
            active_slot,
            proxy_unresolved,
            custom_notifications: self
                .custom_notifications
                .load(std::sync::atomic::Ordering::Acquire),
            extra: self.extra.get().unwrap_or(&empty_extra),
        };
        let raw = serde_json::to_vec_pretty(&file).map_err(UiError::internal)?;
        if raw.len() > MAX_SETTINGS_BYTES {
            return Err(UiError::new(
                "SETTINGS_TOO_LARGE",
                "настройки превышают допустимый размер 2 МБ",
            ));
        }
        // Atomic replace keeps a crash from truncating the last good settings;
        // the helper also makes the file owner-only on Unix.
        crate::config::write_private_json(path, &raw)?;
        Ok(())
    }

    fn persist(
        &self,
        current: &mut AppSettings,
        mut cached: std::sync::MutexGuard<'_, Option<Arc<AppSettings>>>,
    ) -> Result<(), UiError> {
        let auto_mute_changed = cached.as_deref().is_some_and(|previous| {
            previous.auto_mute_new_chats != current.auto_mute_new_chats
        });
        let previously_unavailable = self
            .unavailable_fast
            .load(std::sync::atomic::Ordering::Acquire);
        let unresolved = self
            .proxy_unresolved
            .load(std::sync::atomic::Ordering::Relaxed);
        let prev_rev = current.revision.take();
        let save_res = self.save_with_unresolved(current, &self.slot_lock(), unresolved);
        if let Err(err) = save_res {
            current.revision = prev_rev;
            return Err(err);
        }
        current.revision = Some(prev_rev.unwrap_or(0).saturating_add(1));
        *cached = Some(Arc::new(current.clone()));
        let unavailable = proxy_blocks_network(&current.proxy_url) || unresolved;
        *self.unavailable.lock().unwrap_or_else(|p| p.into_inner()) = Some(unavailable);
        self.unavailable_fast
            .store(unavailable, std::sync::atomic::Ordering::Release);
        self.streamer_mode_fast
            .store(current.streamer_mode, std::sync::atomic::Ordering::Release);
        if auto_mute_changed || previously_unavailable != unavailable {
            self.wake_auto_mute();
        }
        Ok(())
    }

    fn persist_resolved(
        &self,
        current: &mut AppSettings,
        mut cached: std::sync::MutexGuard<'_, Option<Arc<AppSettings>>>,
    ) -> Result<(), UiError> {
        let auto_mute_changed = cached.as_deref().is_some_and(|previous| {
            previous.auto_mute_new_chats != current.auto_mute_new_chats
        });
        let previously_unavailable = self
            .unavailable_fast
            .load(std::sync::atomic::Ordering::Acquire);
        let prev_rev = current.revision.take();
        let save_res = self.save_with_unresolved(current, &self.slot_lock(), false);
        if let Err(err) = save_res {
            current.revision = prev_rev;
            return Err(err);
        }
        current.revision = Some(prev_rev.unwrap_or(0).saturating_add(1));
        *cached = Some(Arc::new(current.clone()));
        self.proxy_unresolved
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let unavailable = proxy_blocks_network(&current.proxy_url);
        *self.unavailable.lock().unwrap_or_else(|p| p.into_inner()) = Some(unavailable);
        self.unavailable_fast
            .store(unavailable, std::sync::atomic::Ordering::Release);
        self.streamer_mode_fast
            .store(current.streamer_mode, std::sync::atomic::Ordering::Release);
        if auto_mute_changed || previously_unavailable != unavailable {
            self.wake_auto_mute();
        }
        Ok(())
    }

    /// The account the app last showed; `None` until the first switch.
    pub fn active_slot(&self) -> Option<String> {
        self.loaded(&mut self.lock());
        self.slot_lock().clone()
    }

    /// Remembers `slot` as the account to reopen into.
    pub fn set_active_slot(&self, slot: &str) {
        // Lock order cached → active_slot (same as persist): hold cached
        // ACROSS the slot acquisition and read the snapshot under it, so a
        // concurrent set() cannot persist between the snapshot and the save
        // (lost toggle) and the order never inverts (ABBA deadlock).
        let mut cached = self.lock();
        let current = self.loaded(&mut cached);
        let unresolved = self
            .proxy_unresolved
            .load(std::sync::atomic::Ordering::Relaxed);
        let is_unavailable = *self
            .unavailable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            == Some(true);
        let mut remembered = self.slot_lock();
        if unresolved || is_unavailable {
            *remembered = Some(slot.to_owned());
            return;
        }
        let save_res = if current.revision.is_some() {
            let mut clean = current.as_ref().clone();
            clean.revision = None;
            self.save_with_unresolved(&clean, &Some(slot.to_owned()), unresolved)
        } else {
            self.save_with_unresolved(current.as_ref(), &Some(slot.to_owned()), unresolved)
        };
        if let Err(err) = save_res {
            tracing::warn!(?err, "failed to save active account slot");
        } else {
            *remembered = Some(slot.to_owned());
            // Same recovery rule as persist: an invalid proxy keeps the block
            // even though the file was just rewritten (final-accept #1).
            let unavailable = proxy_blocks_network(&current.proxy_url) || unresolved;
            *self
                .unavailable
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(unavailable);
            self.unavailable_fast
                .store(unavailable, std::sync::atomic::Ordering::Release);
        }
    }

    fn slot_lock(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.active_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Arc<AppSettings>>> {
        // A panic in a setter leaves the settings unchanged on disk, so the
        // only cost of a poisoned lock is reading the file again.
        self.cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

pub fn sanitize_fingerprint(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    cleaned.trim().chars().take(128).collect()
}

/// Normalizes a user-typed proxy into `socks5://[user:pass@]host:port`.
/// Accepts a bare `host:port` too (socks5 is the only scheme the client
/// speaks); `None` when the shape is wrong.
fn parse_proxy_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let rest = raw
        .strip_prefix("socks5://")
        .or_else(|| raw.strip_prefix("socks5h://"))
        .unwrap_or(raw);
    // Optional credentials, then host:port with no path.
    let (credentials, rest) = match rest.rsplit_once('@') {
        // Only when it looks like user:pass or user (no colons in the host
        // part that could be mistaken for credentials).
        Some((user, host)) if !user.contains(']') && host.contains(':') => {
            // A raw URL-breaking character would make grammers' own Url parse
            // fail later, after `set_proxy_url` already said Ok.
            if user.is_empty()
                || user
                    .chars()
                    .any(|c| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '[' | ']' | '@'))
            {
                return None;
            }
            (format!("{user}@"), host)
        }
        _ => (String::new(), rest),
    };
    let (host, port) = rest.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    if port == 0 {
        return None;
    }
    let host = host.trim();
    if host.is_empty() {
        return None;
    }
    if host.starts_with('[') {
        // A bracketed IPv6 literal must be a real address.
        let inner = host.strip_prefix('[')?.strip_suffix(']')?;
        inner.parse::<std::net::Ipv6Addr>().ok()?;
    } else if host.chars().any(|c| {
        // A bare IPv6 has several colons and must be bracketed; the rest would
        // break the URL grammers builds.
        c.is_whitespace() || matches!(c, '/' | '\\' | '?' | '#' | '@' | '[' | ']' | ':')
    }) {
        return None;
    }
    let normalized = format!("socks5://{credentials}{host}:{port}");
    url::Url::parse(&normalized).ok()?;
    Some(normalized)
}

/// Whether a persisted proxy string must keep the network blocked: it is
/// present but not a usable socks5 address. An empty proxy is a deliberate
/// direct connection and does not block.
fn proxy_blocks_network(raw: &str) -> bool {
    !raw.trim().is_empty() && parse_proxy_url(raw).is_none()
}

fn decode_json_unicode_escapes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // Consume escaped backslash pairs `\\` intact so `\\u0074` stays literal
        // instead of turning its second backslash into an escape introducer.
        if bytes[i] == b'\\' && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
            out.push_str("\\\\");
            i += 2;
            continue;
        }
        if bytes[i] == b'\\' && i + 5 < bytes.len() && bytes[i + 1] == b'u' {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 2..i + 6]) {
                if let Ok(code) = u32::from_str_radix(hex_str, 16) {
                    if let Some(ch) = char::from_u32(code) {
                        // Never inject raw structural quotes or backslashes from string
                        // unicode escapes; preserve them as JSON escapes so string content
                        // cannot forge keys or truncate values.
                        match ch {
                            '"' => out.push_str("\\\""),
                            '\\' => out.push_str("\\\\"),
                            _ => out.push(ch),
                        }
                        i += 6;
                        continue;
                    }
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_empty_or_whitespace_json_string(tail: &str) -> bool {
    let Some(rest) = tail.strip_prefix('"') else {
        return false;
    };
    let mut escaped = false;
    for ch in rest.chars() {
        if escaped {
            // Only whitespace escapes count as whitespace; any other escape is content.
            if !matches!(ch, 't' | 'n' | 'r' | 'f') {
                return false;
            }
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            return true;
        }
        if !ch.is_whitespace() {
            return false;
        }
    }
    false
}

fn raw_mentions_proxy(raw: &[u8]) -> bool {
    let lossy = String::from_utf8_lossy(raw);
    let text = if lossy.contains("\\u") {
        std::borrow::Cow::Owned(decode_json_unicode_escapes(&lossy))
    } else {
        lossy
    };
    let text = text.as_ref();
    for key in [
        "\"proxyUrl\"",
        "\"proxies\"",
        "\"proxyEnabled\"",
        "\"tgWsProxyEnabled\"",
        "\"proxyUnresolved\"",
    ] {
        let mut cursor = 0;
        while let Some(rel) = text[cursor..].find(key) {
            let at = cursor + rel;
            cursor = at + key.len();
            // Skip escaped quotes like `\"proxyUrl\"` inside another JSON string value.
            if at > 0 && text.as_bytes()[at - 1] == b'\\' {
                continue;
            }
            let tail = text[cursor..].trim_start();
            let Some(tail) = tail.strip_prefix(':') else {
                continue;
            };
            let tail = tail.trim_start();
            match key {
                "\"proxyUrl\"" => {
                    if !(tail.is_empty()
                        || tail.starts_with("null")
                        || is_empty_or_whitespace_json_string(tail))
                    {
                        return true;
                    }
                }
                "\"proxies\"" => {
                    if let Some(rest) = tail.strip_prefix('[') {
                        if !rest.trim_start().starts_with(']') {
                            return true;
                        }
                    } else if !tail.is_empty() && !tail.starts_with("null") {
                        return true;
                    }
                }
                _ => {
                    let is_complete_false = tail.strip_prefix("false").is_some_and(|rest| {
                        rest.is_empty()
                            || rest.starts_with(|c: char| {
                                matches!(c, ',' | '}' | ' ' | '\t' | '\r' | '\n')
                            })
                    });
                    if !is_complete_false {
                        return true;
                    }
                }
            }
        }
    }
    false
}

const MAX_SETTINGS_BYTES: usize = 2 * 1024 * 1024;

/// A missing file uses normal defaults. An unreadable or corrupt one blocks
/// the network and enables privacy and preservation switches.
fn load_with_status(path: &Path) -> (SettingsFile, bool, bool) {
    use std::io::Read as _;
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return (SettingsFile::default(), false, false);
        }
        Err(err) => {
            tracing::warn!("settings.json cannot be read ({err}); failing closed");
            return (fail_closed_file(), true, true);
        }
    };
    let mut raw = Vec::new();
    if let Err(err) = file
        .take((MAX_SETTINGS_BYTES + 1) as u64)
        .read_to_end(&mut raw)
    {
        tracing::warn!("settings.json cannot be read ({err}); failing closed");
        return (fail_closed_file(), true, true);
    }
    if raw.len() > MAX_SETTINGS_BYTES {
        tracing::warn!(
            "settings.json exceeds {} bytes; failing closed",
            MAX_SETTINGS_BYTES
        );
        return (fail_closed_file(), true, true);
    }
    match serde_json::from_slice::<SettingsFile>(&raw) {
        Ok(file) => {
            // Syntactically valid JSON can still carry a semantically invalid
            // proxy. Silently dropping it would dial direct behind the user's
            // back (B12), so treat it like a corrupt file and fail closed.
            if proxy_blocks_network(&file.values.proxy_url) {
                tracing::warn!("settings.json has an invalid proxyUrl; failing closed");
                // Keep the user's recoverable switches; only block the network.
                // Replacing them with fail-closed defaults would let a later
                // toggle persist privacy=on and silently clear the proxy (F-3).
                (file, true, false)
            } else {
                (file, false, false)
            }
        }
        Err(err) => {
            tracing::warn!("settings.json is corrupt ({err}); failing closed (privacy on)");
            (fail_closed_file(), true, raw_mentions_proxy(&raw))
        }
    }
}

fn fail_closed_file() -> SettingsFile {
    SettingsFile {
        values: AppSettings {
            ghost_read: true,
            ghost_typing: true,
            ghost_online: true,
            ghost_stories: true,
            save_deleted: true,
            save_ttl: true,
            cache_removed_chats: true,
            ..AppSettings::default()
        },
        active_slot: None,
        proxy_unresolved: false,
        custom_notifications: true,
        extra: Default::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory per test: the defaults test reads the disk, so it must not
    /// race the roundtrip's file in the same folder (tests run in parallel).
    fn dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "project_alpha-settings-test-{}-{}",
            std::process::id(),
            name
        ))
    }

    #[test]
    fn reads_share_one_snapshot_until_a_successful_save() {
        let root = dir("read-snapshot");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        let first = settings.snapshot();
        assert!(settings.network_allowed());
        assert!(settings.set("unknown", true).is_err());
        assert!(Arc::ptr_eq(&first, &settings.snapshot()));
        let saved = settings.set("ghostRead", true).unwrap();
        let latest = settings.snapshot();
        assert_eq!(*latest, saved);
        assert!(!first.ghost_read && latest.ghost_read);
        assert!(Arc::ptr_eq(&latest, &settings.snapshot()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn automatic_muting_defaults_off_and_both_ipc_spellings_persist() {
        let root = dir("auto-mute-new-chats");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        assert!(!settings.get().auto_mute_new_chats);
        let mut wakes = settings.subscribe_auto_mute_wake();
        assert!(
            settings
                .set("autoMuteNewChats", true)
                .unwrap()
                .auto_mute_new_chats
        );
        assert!(wakes.has_changed().unwrap());
        assert_eq!(*wakes.borrow_and_update(), 1);
        assert!(Settings::new(root.clone()).get().auto_mute_new_chats);
        assert!(
            !settings
                .set("auto_mute_new_chats", false)
                .unwrap()
                .auto_mute_new_chats
        );
        assert!(wakes.has_changed().unwrap());
        assert_eq!(*wakes.borrow_and_update(), 2);
        assert!(!Settings::new(root.clone()).get().auto_mute_new_chats);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unrelated_setting_changes_do_not_wake_auto_mute_workers() {
        let root = dir("auto-mute-unrelated-wakeup");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        let wakes = settings.subscribe_auto_mute_wake();

        settings.set("showSeconds", false).unwrap();
        assert!(!wakes.has_changed().unwrap());

        settings.set("autoMuteNewChats", true).unwrap();
        assert!(wakes.has_changed().unwrap());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn notification_sound_persists_only_mute_and_keeps_revisions_and_other_preferences() {
        let root = dir("notification-sound");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        settings.sync_notification_sound(false, false).unwrap();
        assert!(!root.join(FILE_NAME).exists());
        assert!(!settings.silence_native_sound(true));
        let previous = settings.set("ghostRead", true).unwrap();
        settings.sync_notification_sound(false, true).unwrap();
        assert_eq!(settings.get().revision, previous.revision);
        assert!(settings.silence_native_sound(true));
        assert!(!settings.silence_native_sound(false)); // tray-only or another account
        settings.sync_notification_sound(true, false).unwrap();
        settings.sync_notification_sound(true, false).unwrap();
        assert_eq!(settings.get().revision, Some(2));
        assert!(settings.silence_native_sound(true));
        assert!(settings.silence_native_sound(false));
        let reopened = Settings::new(root.clone());
        assert!(reopened.silence_native_sound(false));
        reopened.sync_notification_sound(false, false).unwrap();
        assert_eq!(reopened.get().revision, Some(1));
        assert!(!reopened.silence_native_sound(false));
        assert!(reopened.get().ghost_read);
        assert!(!Settings::new(root.clone()).silence_native_sound(false));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn notification_sound_does_not_automatically_rewrite_broken_preferences() {
        let root = dir("notification-sound-broken");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(FILE_NAME), b"{").unwrap();
        let settings = Settings::new(root.clone());
        assert!(settings.sync_notification_sound(true, false).is_err());
        assert!(settings.silence_native_sound(false));
        assert_eq!(fs::read(root.join(FILE_NAME)).unwrap(), b"{");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn committed_snapshots_are_ordered_but_the_file_stays_portable() {
        let root = dir("snapshot-order");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        let first = settings.set("ghostRead", true).unwrap();
        let second = settings.set_proxy_url("").unwrap();
        let rev = |s: &AppSettings| serde_json::to_value(s).unwrap()["revision"].as_u64();
        assert_eq!(rev(&first), Some(1));
        assert_eq!(rev(&second), Some(2));
        assert!(settings.set("unknown", true).is_err());
        assert_eq!(rev(&settings.get()), Some(2));
        settings.set_active_slot("42");
        let raw = fs::read_to_string(root.join(FILE_NAME)).unwrap();
        assert!(!raw.contains("revision"));
        assert_eq!(rev(&Settings::new(root.clone()).get()), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resetting_ghost_overrides_keeps_per_chat_choices() {
        let root = dir("reset-ghost-only");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        settings.toggle_spoiler_chat("42", 123, true).unwrap();
        let mut p = settings.privacy_for("42");
        p.ghost_read = true;
        settings.set_account_privacy("42", p, None).unwrap();
        settings.toggle_spoiler_chat("42", 456, true).unwrap();
        settings
            .toggle_auto_translate_chat("42", 789, true)
            .unwrap();
        settings.clear_account_privacy("42").unwrap();
        let reloaded = Settings::new(root.clone());
        assert!(!reloaded.privacy_for("42").ghost_read);
        assert_eq!(reloaded.privacy_for("42").spoiler_chat_ids, vec![123, 456]);
        assert_eq!(
            reloaded.get().auto_translate_chats_by_slot.get("42"),
            Some(&vec![789])
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn profile_checkbox_merges_with_current_ghost_and_spoilers() {
        let root = dir("profile-checkbox");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        settings.toggle_spoiler_chat("42", 123, true).unwrap();
        let mut stale = settings.privacy_for("42");
        stale.mark_read_after_send = true;
        settings.toggle_account_ghost("42").unwrap();
        settings.toggle_spoiler_chat("42", 123, false).unwrap();
        settings.toggle_spoiler_chat("42", 456, true).unwrap();
        settings
            .set_account_privacy("42", stale.clone(), Some("markReadAfterSend"))
            .unwrap();
        let saved = Settings::new(root.clone()).privacy_for("42");
        assert!(saved.ghost_read && saved.ghost_typing && saved.ghost_online);
        assert!(saved.mark_read_after_send);
        assert_eq!(saved.spoiler_chat_ids, vec![456]);
        assert!(
            settings
                .set_account_privacy("42", stale, Some("spoilerChatIds"))
                .is_err()
        );
        assert_eq!(settings.privacy_for("42"), saved);
        assert_eq!(settings.privacy_for("43"), AccountPrivacyProfile::default());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn quick_switch_preserves_other_flags_and_logout_clears_the_slot() {
        let root = dir("ghost-quick");
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        settings.set("markReadAfterSend", true).unwrap();
        settings.toggle_spoiler_chat("42", 123, true).unwrap();
        settings
            .toggle_auto_translate_chat("42", 789, true)
            .unwrap();
        settings.toggle_account_ghost("42").unwrap();
        let on = settings.privacy_for("42");
        assert!(on.ghost_read && on.ghost_online && on.ghost_typing && on.mark_read_after_send);
        settings.toggle_account_ghost("42").unwrap();
        let off = settings.privacy_for("42");
        assert!(!off.ghost_read && !off.ghost_online && !off.ghost_typing);
        assert!(off.mark_read_after_send);
        assert_eq!(off.spoiler_chat_ids, vec![123]);
        settings.toggle_spoiler_chat("43", 456, true).unwrap();
        settings.forget_account_settings("42").unwrap();
        let reloaded = Settings::new(root.clone());
        assert!(reloaded.privacy_for("42").spoiler_chat_ids.is_empty());
        assert!(reloaded.get().auto_translate_chats_by_slot.is_empty());
        assert!(!reloaded.get().account_privacy.contains_key("42"));
        assert_eq!(reloaded.privacy_for("43").spoiler_chat_ids, vec![456]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn privacy_defaults_off_display_defaults_on() {
        let settings = Settings::new(dir("defaults"));
        let fresh = settings.get();
        assert!(
            settings.network_allowed(),
            "a missing file is a normal first run"
        );
        // Exhaustive destructure (no `..`): adding any new AppSettings field
        // forces an explicit default posture decision here at compile time.
        let AppSettings {
            revision,
            ghost_read,
            ghost_typing,
            ghost_online,
            mark_read_after_send,
            account_privacy,
            save_deleted,
            save_ttl,
            cache_removed_chats,
            strip_tracking_on_open,
            strip_tracking_on_paste,
            date_of_forwarded_msg,
            show_results_before_voting,
            unlimited_pins,
            shred_before_delete,
            lazy_accounts,
            auto_mute_new_chats,
            show_seconds,
            hide_blocked_messages,
            hide_blocked_replies,
            proxy_url,
            device_model,
            system_version,
            app_version,
            download_boost,
            capture_protection,
            block_dangerous_auto_download,
            block_archive_auto_download,
            tg_ws_proxy_enabled,
            tg_ws_proxy_dc_map,
            proxies,
            active_proxy_id,
            proxy_enabled,
            proxy_rotation_enabled,
            proxy_rotation_timeout_sec,
            bypass_proxy_on_vpn,
            ip_strategy,
            doh_provider,
            custom_doh_url,
            proxy_subscriptions,
            media_route_mode,
            media_proxy_id,
            translation_provider,
            translation_target_lang,
            translation_keep_markdown,
            has_translation_deepl_key,
            translation_deepl_key,
            llm_provider,
            llm_base_url,
            llm_model,
            has_llm_api_keys,
            llm_api_keys,
            llm_system_prompt,
            ai_compose_enabled,
            llm_temperature_tenths,
            auto_translate_chats,
            auto_translate_chats_by_slot,
            spoiler_chats_by_slot,
            disable_link_previews,
            ask_before_sending_sticker,
            ask_before_sending_gif,
            voice_noise_suppression,
            voice_echo_cancellation,
            voice_auto_gain,
            voice_bitrate_kbps,
            streamer_mode,
            native_notify_muted,
            ghost_read_on_reply,
            ghost_read_on_react,
            ghost_read_on_voice,
            ghost_stories,
        } = fresh;
        assert_eq!(revision, None);

        // Privacy / opt-in / network-override flags default OFF.
        assert!(!ghost_read);
        assert!(!ghost_typing);
        assert!(!ghost_online);
        assert!(!mark_read_after_send);
        assert!(!streamer_mode);
        assert!(!native_notify_muted);
        assert!(!ghost_read_on_reply);
        assert!(!ghost_read_on_react);
        assert!(!ghost_read_on_voice);
        assert!(!ghost_stories);
        assert!(account_privacy.is_empty());
        assert!(!save_deleted);
        assert!(!save_ttl);
        assert!(!cache_removed_chats);
        assert!(!unlimited_pins);
        assert!(!shred_before_delete);
        assert!(
            !lazy_accounts,
            "lazy accounts are opt-in: off keeps every account live"
        );
        assert!(!has_translation_deepl_key);
        assert!(!has_llm_api_keys);
        assert!(!auto_mute_new_chats, "automatic muting is opt-in");
        assert!(!hide_blocked_messages);
        assert!(!hide_blocked_replies);
        assert!(!block_archive_auto_download);
        assert!(!tg_ws_proxy_enabled);
        assert!(!proxy_enabled);
        assert!(!proxy_rotation_enabled);
        assert!(!bypass_proxy_on_vpn);
        assert!(!disable_link_previews);
        assert!(!ask_before_sending_sticker);
        assert!(!ask_before_sending_gif);
        assert_eq!(capture_protection, 0);

        // Display, safety, and voice-DSP conveniences default ON.
        assert!(strip_tracking_on_open);
        assert!(strip_tracking_on_paste);
        assert!(date_of_forwarded_msg);
        assert!(show_results_before_voting);
        assert!(show_seconds);
        assert!(block_dangerous_auto_download);
        assert!(translation_keep_markdown);
        assert!(voice_noise_suppression);
        assert!(voice_echo_cancellation);
        assert!(voice_auto_gain);

        // Clean initial strings/collections/bounds.
        assert_eq!(proxy_url, "");
        assert_eq!(device_model, "");
        assert_eq!(system_version, "");
        assert_eq!(app_version, "");
        assert_eq!(download_boost, 0);
        assert_eq!(tg_ws_proxy_dc_map, "");
        assert!(proxies.is_empty());
        assert!(active_proxy_id.is_none());
        assert!(proxy_rotation_timeout_sec >= 5);
        assert_eq!(ip_strategy, 0);
        assert_eq!(doh_provider, 0);
        assert_eq!(custom_doh_url, "");
        assert!(proxy_subscriptions.is_empty());
        assert_eq!(media_route_mode, "same");
        assert!(media_proxy_id.is_none());
        assert_eq!(translation_provider, "google");
        assert!(!translation_target_lang.is_empty());
        assert_eq!(translation_deepl_key, "");
        assert!(!llm_provider.is_empty());
        assert_eq!(llm_base_url, "");
        assert_eq!(llm_model, "");
        assert_eq!(llm_api_keys, "");
        assert_eq!(llm_system_prompt, "");
        assert!(!ai_compose_enabled);
        assert!(llm_temperature_tenths <= 20);
        assert!(auto_translate_chats.is_empty());
        assert!(auto_translate_chats_by_slot.is_empty());
        assert!(spoiler_chats_by_slot.is_empty());
        assert_eq!(voice_bitrate_kbps, 32);
    }

    #[test]
    fn corrupt_settings_fail_closed() {
        let dir = dir("corrupt");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), b"{ not json").unwrap();
        let s = Settings::new(dir.clone()).get();
        assert!(s.ghost_read && s.ghost_typing && s.ghost_online && s.save_deleted);
        assert!(s.save_ttl, "a broken file must not disarm TTL preservation");
        assert!(
            s.cache_removed_chats,
            "a broken file must not disarm removed-chat retention"
        );
        assert!(
            !Settings::new(dir.clone()).network_allowed(),
            "corrupt settings forbid direct dialing"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unreadable_settings_also_fail_closed() {
        let dir = dir("unreadable");
        let _ = std::fs::remove_dir_all(&dir);
        // `settings.json` is a directory, so fs::read fails on every OS.
        std::fs::create_dir_all(dir.join(FILE_NAME)).unwrap();
        let s = Settings::new(dir.clone()).get();
        assert!(s.ghost_read && s.save_deleted && s.save_ttl && s.cache_removed_chats);
        assert!(!Settings::new(dir.clone()).network_allowed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repairing_corrupt_settings_allows_network_again() {
        let dir = dir("repair");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), b"truncated").unwrap();
        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed());
        settings
            .set("ghost_read", true)
            .expect("write a valid replacement file");
        assert!(
            settings.network_allowed(),
            "a successfully persisted valid file lifts the block"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persistence_unknown_preferences_survive_slot_and_setting_saves() {
        let root = dir(&format!("later-version-{}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join(FILE_NAME);
        let layout = serde_json::json!({ "folders": ["Учёба", "Work"], "selected": 1 });
        let input = serde_json::json!({
            "activeSlot": "11", "showSeconds": false, "revision": 88,
            "futureLayout": layout, "futureFlag": false, "futureSelection": null,
        });
        fs::write(&path, serde_json::to_vec(&input).unwrap()).unwrap();
        let settings = Settings::new(root.clone());
        assert_eq!(settings.active_slot().as_deref(), Some("11"));
        settings.set_active_slot("22");
        let check_disk = |seconds: bool| {
            let raw = fs::read(&path).unwrap();
            let saved: serde_json::Value = serde_json::from_slice(&raw).unwrap();
            assert_eq!(saved.get("futureLayout"), Some(&layout));
            assert_eq!(
                saved.get("futureFlag"),
                Some(&serde_json::Value::Bool(false))
            );
            assert_eq!(saved.get("futureSelection"), Some(&serde_json::Value::Null));
            assert_eq!(saved["activeSlot"], "22");
            assert_eq!(saved["showSeconds"], seconds);
            assert!(saved.get("revision").is_none());
            assert!(serde_json::from_slice::<SettingsFile>(&raw).is_ok());
        };
        check_disk(false);
        let reopened = Settings::new(root.clone());
        let changed = reopened.set("showSeconds", true).unwrap();
        assert!(
            serde_json::to_value(changed)
                .unwrap()
                .get("futureLayout")
                .is_none()
        );
        check_disk(true);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_older_file_keeps_its_values_and_gains_the_new_defaults() {
        let dir = dir("upgrade");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // A pre-wave-D file: six privacy keys, none of the new ones.
        std::fs::write(
            dir.join(FILE_NAME),
            r#"{"ghostRead":true,"saveDeleted":true,"proxyUrl":"socks5://127.0.0.1:9050"}"#,
        )
        .unwrap();
        let settings = Settings::new(dir.clone());
        let loaded = settings.get();
        assert!(loaded.ghost_read, "the user's privacy choice survives");
        assert!(loaded.save_deleted);
        assert_eq!(loaded.proxy_url, "socks5://127.0.0.1:9050");
        assert!(loaded.show_seconds, "missing new keys take their defaults");
        assert!(loaded.strip_tracking_on_open);
        assert!(!loaded.unlimited_pins);
        assert!(
            !loaded.lazy_accounts,
            "an older file gains lazyAccounts off (full connect)"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn roundtrip_and_unknown_key() {
        let dir = dir("roundtrip");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        let changed = settings.set("ghost_read", true).expect("valid key");
        assert!(changed.ghost_read);

        // A fresh instance must read the value back from disk, not memory.
        let reloaded = Settings::new(dir.clone());
        assert!(reloaded.get().ghost_read);
        assert!(!reloaded.get().ghost_typing);

        // The camelCase spelling names the same switch.
        let camel = settings.set("ghostTyping", true).expect("camelCase key");
        assert!(camel.ghost_typing);

        // Ghost online accepts both spellings as well.
        let online = settings.set("ghostOnline", true).expect("camelCase key");
        assert!(online.ghost_online);

        // The chat-cache switch rides along in the same file.
        let cached_chats = settings
            .set("cacheRemovedChats", true)
            .expect("camelCase key");
        assert!(cached_chats.cache_removed_chats);

        // Wave-D display switches accept both spellings too.
        let seconds = settings.set("showSeconds", false).expect("camelCase key");
        assert!(!seconds.show_seconds);
        let pins = settings
            .set("unlimited_pins", true)
            .expect("snake_case key");
        assert!(pins.unlimited_pins);
        // Lazy accounts accept both spellings and persist like the rest.
        let lazy = settings.set("lazyAccounts", true).expect("camelCase key");
        assert!(lazy.lazy_accounts);
        assert!(
            Settings::new(dir.clone()).get().lazy_accounts,
            "the choice survives a reload"
        );
        let lazy_off = settings
            .set("lazy_accounts", false)
            .expect("snake_case key");
        assert!(!lazy_off.lazy_accounts);
        let tracking = settings
            .set("stripTrackingOnPaste", false)
            .expect("camelCase key");
        assert!(!tracking.strip_tracking_on_paste);

        assert!(!reloaded.get().shred_before_delete);
        let shred = settings
            .set("shredBeforeDelete", true)
            .expect("camelCase key");
        assert!(shred.shred_before_delete);
        assert!(Settings::new(dir.clone()).get().shred_before_delete);
        let shred_off = settings
            .set("shred_before_delete", false)
            .expect("snake_case key");
        assert!(!shred_off.shred_before_delete);

        let err = settings.set("no_such_key", true).expect_err("unknown key");
        assert_eq!(err.code, "SETTING_UNKNOWN");

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proxy_url_rejects_shapes_grammers_cannot_parse() {
        for bad in [
            "::1:1080",            // bare IPv6 must be bracketed
            "user:p/ss@host:1080", // a slash in the password breaks the URL
            "user:p#ss@host:1080", // as does a fragment marker
            "host:0",              // no usable port
            "[::1]x:1080",         // malformed brackets
            "host/path:1080",
        ] {
            assert!(parse_proxy_url(bad).is_none(), "{bad} must be rejected");
        }
        assert_eq!(
            parse_proxy_url("[::1]:1080").as_deref(),
            Some("socks5://[::1]:1080")
        );
    }

    #[test]
    fn a_corrupt_file_with_a_proxy_stays_blocked_until_set_explicitly() {
        let dir = dir("corrupt-proxy");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Truncated JSON: unparseable, but the proxy was clearly configured.
        std::fs::write(
            dir.join(FILE_NAME),
            br#"{"ghostRead":true,"proxyUrl":"socks5://127.0.0.1:9050""#,
        )
        .unwrap();
        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed());
        // An unrelated toggle must not silently dial direct.
        settings.set("ghost_read", true).unwrap();
        assert!(
            !settings.network_allowed(),
            "a toggle must not clear an unresolved proxy"
        );
        // Naming a proxy explicitly (even empty = direct) is the way out.
        settings.set_proxy_url("").unwrap();
        assert!(settings.network_allowed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_active_slot_and_proxy_disable_do_not_bypass_corrupt_block() {
        let dir_plain = dir("corrupt-slot");
        let _ = std::fs::remove_dir_all(&dir_plain);
        std::fs::create_dir_all(&dir_plain).unwrap();
        std::fs::write(dir_plain.join(FILE_NAME), b"{corrupt").unwrap();
        let plain = Settings::new(dir_plain.clone());
        assert!(!plain.network_allowed());
        plain.set_active_slot("111");
        assert!(
            !plain.network_allowed(),
            "set_active_slot must not fail open on corrupt settings.json"
        );
        let _ = std::fs::remove_dir_all(&dir_plain);

        let dir_proxy = dir("corrupt-proxy-disable");
        let _ = std::fs::remove_dir_all(&dir_proxy);
        std::fs::create_dir_all(&dir_proxy).unwrap();
        std::fs::write(
            dir_proxy.join(FILE_NAME),
            br#"{"ghostRead":true,"proxyUrl":"socks5://127.0.0.1:9050""#,
        )
        .unwrap();
        let with_proxy = Settings::new(dir_proxy.clone());
        assert!(!with_proxy.network_allowed());
        with_proxy.set_proxy_enabled(false).unwrap();
        assert!(
            !with_proxy.network_allowed(),
            "set_proxy_enabled(false) must not clear unresolved proxy"
        );
        with_proxy.select_proxy(None).unwrap();
        assert!(
            !with_proxy.network_allowed(),
            "select_proxy(None) must not clear unresolved proxy"
        );
        let _ = std::fs::remove_dir_all(&dir_proxy);
    }

    #[test]
    fn proxy_url_validation_and_persistence() {
        let dir = dir("proxy");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        // Bare host:port is accepted and normalized to socks5://.
        let changed = settings
            .set_proxy_url(" 127.0.0.1:9050 ")
            .expect("bare host:port");
        assert_eq!(changed.proxy_url, "socks5://127.0.0.1:9050");
        assert_eq!(settings.proxy_url(), "socks5://127.0.0.1:9050");

        // A full URL passes through unchanged (after trimming).
        settings.set_proxy_url("socks5://proxy.local:1080").unwrap();
        assert_eq!(settings.proxy_url(), "socks5://proxy.local:1080");

        // Credentials ride along (tokio-socks speaks user:pass).
        settings.set_proxy_url("user:secret@10.0.0.2:1080").unwrap();
        assert_eq!(settings.proxy_url(), "socks5://user:secret@10.0.0.2:1080");

        // Garbage is rejected with a stable code.
        for bad in [
            "127.0.0.1",
            "no-port",
            ":9050",
            "host:99999",
            "a b:1",
            "socks5://h:1/x",
        ] {
            assert!(
                settings.set_proxy_url(bad).is_err(),
                "{bad} must be rejected"
            );
        }

        // Empty clears the proxy, both in memory and on disk.
        settings.set_proxy_url("").unwrap();
        assert_eq!(settings.proxy_url(), "");
        Settings::new(dir.clone()).proxy_url();

        // The proxy survives a reload, and does not clobber the switches.
        settings.set_proxy_url("10.0.0.1:1080").unwrap();
        settings.set("ghost_read", true).unwrap();
        let reloaded = Settings::new(dir.clone());
        assert_eq!(reloaded.proxy_url(), "socks5://10.0.0.1:1080");
        assert!(reloaded.get().ghost_read);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_semantically_invalid_proxy_file_fails_closed() {
        let dir = dir("bad-proxy-file");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(FILE_NAME),
            r#"{"ghostRead":false,"saveDeleted":false,"proxyUrl":"garbage"}"#,
        )
        .unwrap();

        let settings = Settings::new(dir.clone());
        assert!(
            !settings.network_allowed(),
            "an invalid proxy must not silently dial direct"
        );
        // The user's recoverable switches survive; only the network is blocked.
        assert!(!settings.get().ghost_read);
        assert!(!settings.get().save_deleted);

        // A valid replacement is an explicit recovery and lifts the block
        // without clobbering the user's switches or silently clearing proxy.
        settings.set_proxy_url("127.0.0.1:9050").unwrap();
        assert!(settings.network_allowed());
        assert!(!settings.get().ghost_read);
        assert!(!settings.get().save_deleted);
        assert_eq!(settings.proxy_url(), "socks5://127.0.0.1:9050");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_proxy_block_survives_unrelated_writes() {
        // Final-accept #1: persist/set_active_slot used to clear the fail-closed
        // flag unconditionally, so ANY toggle or account switch lifted the block
        // while the invalid proxy stayed in the file → silent direct dial.
        let dir = dir("invalid-proxy-persist");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(FILE_NAME),
            r#"{"ghostRead":false,"proxyUrl":"garbage"}"#,
        )
        .unwrap();

        let settings = Settings::new(dir.clone());
        assert!(!settings.network_allowed());
        settings.set("show_seconds", false).unwrap();
        assert!(
            !settings.network_allowed(),
            "a toggle must not lift the invalid-proxy block"
        );
        settings.set_active_slot("111");
        assert!(
            !settings.network_allowed(),
            "an account switch must not lift it either"
        );

        // Only an explicit valid proxy (or clearing it) is a recovery.
        settings.set_proxy_url("127.0.0.1:9050").unwrap();
        assert!(settings.network_allowed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn device_fingerprint_trims_clamps_and_persists() {
        let dir = dir("fingerprint");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        let defaults = settings.get();
        assert_eq!(defaults.device_model, "");
        assert_eq!(defaults.system_version, "");
        assert_eq!(defaults.app_version, "");

        let long_model = "X".repeat(200);
        let updated = settings
            .set_device_fingerprint(&format!("  {long_model}  "), " Windows 11\n", " 5.10.0 ")
            .expect("valid fingerprint");
        assert_eq!(updated.device_model.chars().count(), 128);
        assert_eq!(updated.system_version, "Windows 11");
        assert_eq!(updated.app_version, "5.10.0");

        let reloaded = Settings::new(dir.clone()).get();
        assert_eq!(reloaded.device_model.chars().count(), 128);
        assert_eq!(reloaded.system_version, "Windows 11");
        assert_eq!(reloaded.app_version, "5.10.0");

        let cleared = settings.set_device_fingerprint("  ", "", "").unwrap();
        assert_eq!(cleared.device_model, "");
        assert_eq!(cleared.system_version, "");
        assert_eq!(cleared.app_version, "");

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_boost_clamps_and_persists() {
        let dir = dir("download-boost");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        assert_eq!(settings.get().download_boost, 0);

        let updated = settings.set_download_boost(99).unwrap();
        assert_eq!(updated.download_boost, 2);

        let reloaded = Settings::new(dir.clone()).get();
        assert_eq!(reloaded.download_boost, 2);

        let reset = settings.set_download_boost(1).unwrap();
        assert_eq!(reset.download_boost, 1);

        let cap = settings.set_capture_protection(9).unwrap();
        assert_eq!(cap.capture_protection, 2);
        assert_eq!(Settings::new(dir.clone()).get().capture_protection, 2);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn per_account_privacy_and_spoiler_chats_fallback_and_override() {
        let dir = dir("account-privacy");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        settings.set("ghost_read", true).unwrap();
        settings.set("mark_read_after_send", true).unwrap();

        let fallback = settings.privacy_for("slot_a");
        assert!(fallback.ghost_read);
        assert!(fallback.mark_read_after_send);
        assert!(fallback.spoiler_chat_ids.is_empty());

        settings
            .set_account_privacy(
                "slot_a",
                AccountPrivacyProfile {
                    ghost_read: false,
                    ghost_typing: true,
                    ..AccountPrivacyProfile::default()
                },
                None,
            )
            .unwrap();
        let overridden = settings.privacy_for("slot_a");
        assert!(!overridden.ghost_read);
        assert!(overridden.ghost_typing);
        assert!(settings.privacy_for("slot_b").ghost_read);

        settings
            .toggle_spoiler_chat("slot_a", -100123, true)
            .unwrap();
        assert_eq!(
            settings.privacy_for("slot_a").spoiler_chat_ids,
            vec![-100123]
        );
        settings
            .toggle_spoiler_chat("slot_a", -100123, false)
            .unwrap();
        assert!(settings.privacy_for("slot_a").spoiler_chat_ids.is_empty());

        // Adding a spoiler chat on a fallback slot must NOT freeze global ghost settings.
        settings
            .toggle_spoiler_chat("slot_b", -100999, true)
            .unwrap();
        assert!(settings.privacy_for("slot_b").ghost_read);
        assert!(settings.privacy_for("slot_b").mark_read_after_send);
        settings.set("ghost_read", false).unwrap();
        settings.set("mark_read_after_send", false).unwrap();
        assert!(!settings.privacy_for("slot_b").ghost_read);
        assert!(!settings.privacy_for("slot_b").mark_read_after_send);
        assert_eq!(
            settings.privacy_for("slot_b").spoiler_chat_ids,
            vec![-100999]
        );
        settings.set("ghost_read", true).unwrap();
        settings.set("mark_read_after_send", true).unwrap();

        settings.clear_account_privacy("slot_a").unwrap();
        assert!(Settings::new(dir.clone()).privacy_for("slot_a").ghost_read);

        settings
            .toggle_auto_translate_chat("slot_a", 42, true)
            .unwrap();
        let snap = settings.get();
        assert_eq!(
            snap.auto_translate_chats_by_slot
                .get("slot_a")
                .cloned()
                .unwrap_or_default(),
            vec![42]
        );
        assert!(snap.auto_translate_chats_by_slot.get("slot_b").is_none());
        settings
            .toggle_auto_translate_chat("slot_a", 42, false)
            .unwrap();
        assert!(settings.get().auto_translate_chats_by_slot.is_empty());

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn llm_provider_switch_clears_previous_api_key_when_unchanged() {
        let dir = dir("llm-key-isolation");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        let vault = crate::vault::SecretVault::new(dir.clone());
        settings
            .set_translation_settings_with_vault(
                &vault,
                "llm",
                "ru",
                true,
                "",
                "openai",
                "",
                "gpt-4o-mini",
                "sk-openai-secret",
                "",
                3,
            )
            .unwrap();
        assert!(settings.get().llm_api_keys.is_empty());
        assert_eq!(vault.get(VAULT_LLM_KEYS).unwrap().as_deref(), Some("sk-openai-secret"));

        // Switching to Groq while passing the stale OpenAI key must drop it.
        let switched = settings
            .set_translation_settings_with_vault(
                &vault,
                "llm",
                "ru",
                true,
                "",
                "groq",
                "",
                "",
                "sk-openai-secret",
                "",
                3,
            )
            .unwrap();
        assert_eq!(switched.llm_provider, "groq");
        assert!(switched.llm_api_keys.is_empty());

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_translation_settings_leave_vault_secrets_unchanged() {
        let dir = dir("vault-invalid-settings");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        let vault = crate::vault::SecretVault::new(dir.clone());
        vault.set(VAULT_DEEPL_KEY, "old-deepl-key").unwrap();
        vault.set(VAULT_LLM_KEYS, "old-llm-key").unwrap();

        let result = settings.set_translation_settings_with_vault(
            &vault,
            "llm",
            "ru",
            true,
            "new-deepl-key",
            "custom",
            "https://api.example.test/v1",
            "bad model",
            "new-llm-key",
            "",
            3,
        );

        assert!(result.is_err());
        assert_eq!(vault.get(VAULT_DEEPL_KEY).unwrap().as_deref(), Some("old-deepl-key"));
        assert_eq!(vault.get(VAULT_LLM_KEYS).unwrap().as_deref(), Some("old-llm-key"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_persist_failure_restores_vault_secrets() {
        let dir = dir("vault-settings-persist-failure");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        let vault = crate::vault::SecretVault::new(dir.clone());
        settings
            .set_translation_settings_with_vault(
                &vault,
                "llm",
                "ru",
                true,
                "old-deepl-key",
                "openai",
                "",
                "gpt-4o-mini",
                "old-llm-key",
                "",
                3,
            )
            .unwrap();

        let settings_path = dir.join(FILE_NAME);
        std::fs::remove_file(&settings_path).unwrap();
        std::fs::create_dir(&settings_path).unwrap();
        let result = settings.set_translation_settings_with_vault(
            &vault,
            "llm",
            "ru",
            true,
            "new-deepl-key",
            "openai",
            "",
            "gpt-4o-mini",
            "new-llm-key",
            "",
            3,
        );

        assert!(result.is_err());
        assert_eq!(vault.get(VAULT_DEEPL_KEY).unwrap().as_deref(), Some("old-deepl-key"));
        assert_eq!(vault.get(VAULT_LLM_KEYS).unwrap().as_deref(), Some("old-llm-key"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_translation_keys_to_vault_and_scrubs_settings_json() {
        let dir = dir("vault-migrate-translate");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let legacy_json = serde_json::json!({
            "translationDeeplKey": "deepl-super-secret:fx",
            "llmApiKeys": "sk-legacy-llm-secret",
            "llmProvider": "openai"
        });
        std::fs::write(dir.join(FILE_NAME), serde_json::to_string_pretty(&legacy_json).unwrap()).unwrap();

        let settings = Settings::new(dir.clone());
        let vault = crate::vault::SecretVault::new(dir.clone());
        assert!(settings.migrate_secrets_to_vault(&vault).unwrap());

        assert_eq!(vault.get(VAULT_DEEPL_KEY).unwrap().as_deref(), Some("deepl-super-secret:fx"));
        assert_eq!(vault.get(VAULT_LLM_KEYS).unwrap().as_deref(), Some("sk-legacy-llm-secret"));

        let disk = std::fs::read_to_string(dir.join(FILE_NAME)).unwrap();
        assert!(!disk.contains("deepl-super-secret:fx"), "settings.json must not retain DeepL key");
        assert!(!disk.contains("sk-legacy-llm-secret"), "settings.json must not retain LLM key");

        let snap = settings.get();
        assert!(snap.has_translation_deepl_key);
        assert!(snap.has_llm_api_keys);
        assert!(snap.translation_deepl_key.is_empty());
        assert!(snap.llm_api_keys.is_empty());

        let ipc_json = serde_json::to_string(&snap).unwrap();
        assert!(!ipc_json.contains("deepl-super-secret:fx"));
        assert!(!ipc_json.contains("sk-legacy-llm-secret"));

        // Hydrate for translate.rs keeps plaintext in memory only.
        let hydrated = settings.translation_settings_with_vault(&vault).unwrap();
        assert_eq!(hydrated.translation_deepl_key, "deepl-super-secret:fx");
        assert_eq!(hydrated.llm_api_keys, "sk-legacy-llm-secret");

        // Switching LLM provider with KEEP_SECRET_SENTINEL wipes vaulted LLM key.
        let switched = settings
            .set_translation_settings_with_vault(
                &vault,
                "llm",
                "ru",
                true,
                KEEP_SECRET_SENTINEL,
                "groq",
                "",
                "",
                KEEP_SECRET_SENTINEL,
                "",
                3,
            )
            .unwrap();
        assert!(switched.has_translation_deepl_key, "unrelated DeepL key must be preserved");
        assert!(!switched.has_llm_api_keys, "LLM key must be wiped on provider change");
        assert_eq!(vault.get(VAULT_LLM_KEYS).unwrap(), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn translation_settings_with_vault_uses_current_destination_and_key_together() {
        let dir = dir("vault-translation-snapshot");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let settings = Settings::new(dir.clone());
        let vault = crate::vault::SecretVault::new(dir.clone());

        settings
            .set_translation_settings_with_vault(
                &vault, "llm", "ru", true, "", "custom", "https://old.example/v1",
                "old-model", "old-key", "", 3,
            )
            .unwrap();
        let old_snapshot = settings.get();
        assert_eq!(old_snapshot.llm_base_url, "https://old.example/v1");

        settings
            .set_translation_settings_with_vault(
                &vault, "llm", "ru", true, "", "custom", "https://new.example/v1",
                "new-model", "new-key", "", 3,
            )
            .unwrap();

        // A reader must not hydrate the stale pre-update settings snapshot
        // with the newly saved key. It obtains the settings and key together.
        let current = settings.translation_settings_with_vault(&vault).unwrap();
        assert_eq!(current.llm_base_url, "https://new.example/v1");
        assert_eq!(current.llm_model, "new-model");
        assert_eq!(current.llm_api_keys, "new-key");
        assert!(old_snapshot.llm_api_keys.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn secret_migration_preserves_existing_vault_values_on_retry() {
        let dir = dir("vault-migrate-preserve-existing");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let legacy_json = serde_json::json!({
            "translationDeeplKey": "stale-deepl-key",
            "llmApiKeys": "stale-llm-key",
            "llmProvider": "openai"
        });
        std::fs::write(
            dir.join(FILE_NAME),
            serde_json::to_string_pretty(&legacy_json).unwrap(),
        )
        .unwrap();

        let settings = Settings::new(dir.clone());
        let vault = crate::vault::SecretVault::new(dir.clone());
        vault.set(VAULT_DEEPL_KEY, "current-deepl-key").unwrap();
        vault.set(VAULT_LLM_KEYS, "current-llm-key").unwrap();

        assert!(settings.migrate_secrets_to_vault(&vault).unwrap());
        assert_eq!(vault.get(VAULT_DEEPL_KEY).unwrap().as_deref(), Some("current-deepl-key"));
        assert_eq!(vault.get(VAULT_LLM_KEYS).unwrap().as_deref(), Some("current-llm-key"));
        let disk = std::fs::read_to_string(dir.join(FILE_NAME)).unwrap();
        assert!(!disk.contains("stale-deepl-key"));
        assert!(!disk.contains("stale-llm-key"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_account_privacy_merges_existing_spoiler_chats_by_slot() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-spoiler-merge-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        settings.toggle_spoiler_chat("slot1", 1001, true).unwrap();
        settings.toggle_spoiler_chat("slot1", 1002, true).unwrap();

        let mut profile = AccountPrivacyProfile::default();
        profile.spoiler_chat_ids = vec![1002, 1003];
        let updated = settings
            .set_account_privacy("slot1", profile, None)
            .unwrap();
        let saved = updated.account_privacy.get("slot1").unwrap();
        assert_eq!(saved.spoiler_chat_ids, vec![1001, 1002, 1003]);
        assert!(!updated.spoiler_chats_by_slot.contains_key("slot1"));

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_account_privacy_preserves_unmentioned_fields_and_spoilers() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-privacy-patch-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        settings.set("ghostRead", true).unwrap();
        settings.set("ghostTyping", true).unwrap();
        settings.set("ghostOnline", true).unwrap();
        settings.set("saveDeleted", true).unwrap();
        settings.toggle_spoiler_chat("slot1", 1001, true).unwrap();
        settings.toggle_spoiler_chat("slot1", 1002, true).unwrap();

        // Simulate a concurrent field-scoped write enabling markReadAfterSend.
        settings
            .set_account_privacy(
                "slot1",
                AccountPrivacyProfile {
                    mark_read_after_send: true,
                    ..AccountPrivacyProfile::default()
                },
                Some("markReadAfterSend"),
            )
            .unwrap();

        // Apply a patch (e.g. Stealth preset) without markReadAfterSend or saveTtl.
        // Concurrent markReadAfterSend=true and spoiler chats must survive untouched.
        let updated = settings
            .patch_account_privacy(
                "slot1",
                AccountPrivacyPatch {
                    ghost_read: Some(false),
                    ghost_typing: Some(true),
                    ghost_online: Some(true),
                    save_deleted: Some(true),
                    cache_removed_chats: Some(true),
                    ..AccountPrivacyPatch::default()
                },
            )
            .unwrap();

        let saved = updated.account_privacy.get("slot1").unwrap();
        assert!(!saved.ghost_read, "explicit false overrides global true");
        assert!(saved.ghost_typing);
        assert!(saved.ghost_online);
        assert!(
            saved.mark_read_after_send,
            "patch must preserve unmentioned mark_read_after_send"
        );
        assert!(saved.save_deleted);
        assert!(!saved.save_ttl);
        assert!(saved.cache_removed_chats);
        assert_eq!(saved.spoiler_chat_ids, vec![1001, 1002]);
        assert!(!updated.spoiler_chats_by_slot.contains_key("slot1"));

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_global_privacy_is_atomic_and_preserves_accounts_stories_and_spoilers() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-global-patch-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        settings.set("ghostStories", true).unwrap();
        settings.set("stripTrackingOnOpen", true).unwrap();
        settings.set("markReadAfterSend", true).unwrap();
        settings.toggle_spoiler_chat("slotA", 4201, true).unwrap();
        let before = settings
            .patch_account_privacy(
                "slotA",
                AccountPrivacyPatch {
                    ghost_read: Some(false),
                    ghost_typing: Some(true),
                    ghost_online: Some(false),
                    save_deleted: Some(true),
                    ..AccountPrivacyPatch::default()
                },
            )
            .unwrap();
        let before_rev = before.revision.unwrap_or(0);

        let updated = settings
            .patch_global_privacy(GlobalPrivacyPatch {
                ghost_read: Some(true),
                ghost_typing: Some(true),
                ghost_online: Some(true),
                save_deleted: Some(true),
                cache_removed_chats: Some(true),
                shred_before_delete: Some(true),
                ..GlobalPrivacyPatch::default()
            })
            .unwrap();

        assert_eq!(updated.revision.unwrap_or(0), before_rev + 1);
        assert!(updated.ghost_read);
        assert!(updated.ghost_typing);
        assert!(updated.ghost_online);
        assert!(updated.save_deleted);
        assert!(updated.cache_removed_chats);
        assert!(updated.shred_before_delete);
        // Unmentioned global flags & unrelated settings stay untouched.
        assert!(updated.mark_read_after_send);
        assert!(!updated.save_ttl);
        assert!(updated.ghost_stories);
        assert!(updated.strip_tracking_on_open);
        // Per-account overrides & spoiler lists stay untouched.
        let slot_a = updated.account_privacy.get("slotA").unwrap();
        assert!(!slot_a.ghost_read);
        assert!(slot_a.ghost_typing);
        assert!(!slot_a.ghost_online);
        assert!(slot_a.save_deleted);
        assert_eq!(slot_a.spoiler_chat_ids, vec![4201]);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_global_privacy_noop_and_write_failure_leave_state_unchanged() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-global-patch-fail-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        let initial = settings.set("ghostRead", false).unwrap();
        let initial_rev = initial.revision.unwrap_or(0);

        // Empty patch is a clean no-op without bumping revision.
        let noop = settings
            .patch_global_privacy(GlobalPrivacyPatch::default())
            .unwrap();
        assert_eq!(noop.revision.unwrap_or(0), initial_rev);

        // Replace settings file with a directory to force write failure on Windows/Unix.
        let path = dir.join("settings.json");
        let _ = std::fs::remove_file(&path);
        std::fs::create_dir_all(&path).unwrap();

        let err = settings.patch_global_privacy(GlobalPrivacyPatch {
            ghost_read: Some(true),
            ghost_typing: Some(true),
            ghost_online: Some(true),
            save_deleted: Some(true),
            ..GlobalPrivacyPatch::default()
        });
        assert!(err.is_err());

        let after = settings.get();
        assert_eq!(after.revision.unwrap_or(0), initial_rev);
        assert!(!after.ghost_read);
        assert!(!after.ghost_typing);
        assert!(!after.ghost_online);
        assert!(!after.save_deleted);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_account_privacy_creates_override_without_mutating_global() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-account-create-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        settings.set("ghostRead", true).unwrap();
        settings.set("ghostTyping", true).unwrap();
        settings.set("ghostOnline", false).unwrap();
        settings.set("markReadAfterSend", true).unwrap();
        settings.set("saveDeleted", true).unwrap();

        // slot_b has NO prior override; patching ghostOnline creates its profile
        // from the latest effective global values without mutating global flags.
        let updated = settings
            .patch_account_privacy(
                "slot_b",
                AccountPrivacyPatch {
                    ghost_online: Some(true),
                    ..AccountPrivacyPatch::default()
                },
            )
            .unwrap();

        assert!(!updated.ghost_online, "global ghost_online must remain false");
        assert!(updated.ghost_read);
        assert!(updated.ghost_typing);
        assert!(updated.mark_read_after_send);
        assert!(updated.save_deleted);
        let slot_b = updated.account_privacy.get("slot_b").unwrap();
        assert!(slot_b.ghost_read);
        assert!(slot_b.ghost_typing);
        assert!(slot_b.ghost_online);
        assert!(slot_b.mark_read_after_send);
        assert!(slot_b.save_deleted);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_account_privacy_rejects_invalid_slots() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-privacy-patch-invalid-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        for bad in ["", "..", "a/b", "a\\b", "bad slot"] {
            assert!(
                settings
                    .patch_account_privacy(bad, AccountPrivacyPatch::default())
                    .is_err(),
                "expected invalid slot {bad:?} to be rejected"
            );
        }
        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_media_proxy_after_subscription_refresh_or_delete_resets_media_mode() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-settings-media-sub-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        let mut sub = crate::net::subscription::ProxySubscription {
            id: "sub-media".into(),
            name: "Media Sub".into(),
            url: "https://example.com/sub".into(),
            user_agent: String::new(),
            send_hwid: false,
            auto_update_hours: 0,
            last_updated_at: None,
            last_error: String::new(),
            upload_bytes: None,
            download_bytes: None,
            total_bytes: None,
            expire_at: None,
            node_count: 1,
        };
        let mut node =
            crate::net::proxy_store::parse_single_proxy_link("socks5://127.0.0.1:1080").unwrap();
        node.id = "sub-node-1".into();
        node.enabled = true;
        node.subscription_id = Some(sub.id.clone());
        {
            let mut cached = settings.lock();
            let mut cur = settings.ensure_loaded_locked(&mut cached);
            cur.proxy_enabled = false;
            cur.proxy_subscriptions.push(sub.clone());
            cur.proxies.push(node.clone());
            cur.media_route_mode = "proxy".into();
            cur.media_proxy_id = Some(node.id.clone());
            settings.persist(&mut cur, cached).unwrap();
        }
        // Refresh drops sub-node-1 -> media_proxy_id cleared and media_route_mode reset to "same".
        let refreshed = settings
            .apply_subscription_refresh(
                &sub.id,
                Ok(crate::net::subscription::SubscriptionFetchResult {
                    entries: vec![],
                    profile_title: None,
                    upload_bytes: None,
                    download_bytes: None,
                    total_bytes: None,
                    expire_at: None,
                    fetched_at: 1_700_000_000,
                }),
            )
            .unwrap();
        assert_eq!(refreshed.media_proxy_id, None);
        assert_eq!(refreshed.media_route_mode, "same");
        assert!(
            crate::net::NetManager::new()
                .prepare_connection_sync(&refreshed)
                .is_ok()
        );

        // Re-add node, select for media, then delete subscription -> also resets mode cleanly.
        {
            let mut cached = settings.lock();
            let mut cur = settings.ensure_loaded_locked(&mut cached);
            sub.node_count = 1;
            cur.proxies.push(node.clone());
            cur.media_route_mode = "proxy".into();
            cur.media_proxy_id = Some(node.id.clone());
            settings.persist(&mut cur, cached).unwrap();
        }
        let deleted = settings.delete_subscription(&sub.id).unwrap();
        assert_eq!(deleted.media_proxy_id, None);
        assert_eq!(deleted.media_route_mode, "same");
        assert!(
            crate::net::NetManager::new()
                .prepare_connection_sync(&deleted)
                .is_ok()
        );

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wave2_subscription_namespacing_url_guard_canonical_dedup_and_ping_monotonic() {
        let dir = dir("wave2-net");
        let _ = std::fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        // #065: Canonical URL dedup in save_subscription.
        let sub_a = crate::net::subscription::ProxySubscription {
            id: String::new(),
            name: "Alpha".into(),
            url: "HTTPS://SUB.EXAMPLE.TEST/list".into(),
            user_agent: String::new(),
            send_hwid: false,
            auto_update_hours: 12,
            last_updated_at: None,
            last_error: String::new(),
            upload_bytes: None,
            download_bytes: None,
            total_bytes: None,
            expire_at: None,
            node_count: 0,
        };
        let s1 = settings.save_subscription(sub_a.clone()).unwrap();
        assert_eq!(s1.proxy_subscriptions.len(), 1);
        let id_a = s1.proxy_subscriptions[0].id.clone();

        let mut sub_a_dup = sub_a.clone();
        sub_a_dup.url = "https://sub.example.test/list".into();
        sub_a_dup.name = "Alpha Updated".into();
        let s2 = settings.save_subscription(sub_a_dup).unwrap();
        assert_eq!(s2.proxy_subscriptions.len(), 1);
        assert_eq!(s2.proxy_subscriptions[0].id, id_a);
        assert_eq!(s2.proxy_subscriptions[0].name, "Alpha Updated");

        let mut sub_b = sub_a;
        sub_b.name = "Beta".into();
        sub_b.url = "https://other.example.test/list".into();
        let s3 = settings.save_subscription(sub_b).unwrap();
        assert_eq!(s3.proxy_subscriptions.len(), 2);
        let id_b = s3.proxy_subscriptions[1].id.clone();

        // #062: Identical proxy nodes across two subscriptions must not collide in ID.
        let shared = crate::net::proxy_store::ProxyEntry {
            id: "same-raw-id".into(),
            kind: crate::net::proxy_store::ProxyKind::Socks5,
            host: "10.0.0.5".into(),
            port: 1080,
            ..Default::default()
        };
        let fetch_ok = || {
            Ok(crate::net::subscription::SubscriptionFetchResult {
                entries: vec![shared.clone()],
                profile_title: None,
                upload_bytes: None,
                download_bytes: None,
                total_bytes: None,
                expire_at: None,
                fetched_at: 1_750_000_000,
            })
        };
        settings
            .apply_subscription_refresh_checked(
                &id_a,
                Some("https://sub.example.test/list"),
                fetch_ok(),
            )
            .unwrap();
        let after_both = settings
            .apply_subscription_refresh_checked(
                &id_b,
                Some("https://other.example.test/list"),
                fetch_ok(),
            )
            .unwrap();
        assert_eq!(after_both.proxies.len(), 2);
        assert_ne!(after_both.proxies[0].id, after_both.proxies[1].id);
        let p0_id = after_both.proxies[0].id.clone();

        // #092: Stale ping timestamp cannot overwrite a fresher check.
        settings
            .update_proxy_pings(&[(p0_id.clone(), Some(40), 2000)])
            .unwrap();
        let after_stale = settings
            .update_proxy_pings(&[(p0_id.clone(), None, 1999)])
            .unwrap();
        let p0 = after_stale.proxies.iter().find(|p| p.id == p0_id).unwrap();
        assert_eq!(p0.last_ping_ms, Some(40));
        assert_eq!(p0.last_checked_at, Some(2000));

        // #064: URL mismatch is ignored cleanly.
        let mismatch = settings
            .apply_subscription_refresh_checked(
                &id_a,
                Some("https://stale.example.test/old"),
                Ok(crate::net::subscription::SubscriptionFetchResult {
                    entries: vec![],
                    profile_title: None,
                    upload_bytes: None,
                    download_bytes: None,
                    total_bytes: None,
                    expire_at: None,
                    fetched_at: 1_750_000_100,
                }),
            )
            .unwrap();
        assert_eq!(mismatch.proxies.len(), 2);

        // #064: Clearing the last remaining proxy turns proxy_enabled off to preserve invariant.
        settings.select_proxy(Some(&p0_id)).unwrap();
        settings.set_proxy_enabled(true).unwrap();
        settings.delete_subscription(&id_b).unwrap();
        let emptied = settings
            .apply_subscription_refresh_checked(
                &id_a,
                Some("https://sub.example.test/list"),
                Ok(crate::net::subscription::SubscriptionFetchResult {
                    entries: vec![],
                    profile_title: None,
                    upload_bytes: None,
                    download_bytes: None,
                    total_bytes: None,
                    expire_at: None,
                    fetched_at: 1_750_000_200,
                }),
            )
            .unwrap();
        assert!(emptied.proxies.is_empty());
        assert_eq!(emptied.active_proxy_id, None);
        assert!(!emptied.proxy_enabled);

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn select_disabled_proxy_keeps_corrupt_unresolved_proxy_blocked() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_settings_disabled_proxy_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Corrupt JSON that still contains a proxy hint -> fail-closed unresolved state.
        std::fs::write(
            dir.join("settings.json"),
            br#"{"proxyEnabled":true,"proxyUrl":"socks5://127.0.0.1:1080", broken"#,
        )
        .unwrap();
        let settings = Settings::new(dir.clone());
        assert!(
            !settings.network_allowed(),
            "corrupt proxy config must start blocked"
        );

        let disabled = crate::net::proxy_store::ProxyEntry {
            id: "disabled-p1".into(),
            label: "Disabled".into(),
            kind: crate::net::proxy_store::ProxyKind::Socks5,
            host: "127.0.0.1".into(),
            port: 1080,
            enabled: false,
            ..Default::default()
        };
        let saved = settings.save_proxy(disabled).unwrap();
        let id = saved.proxies[0].id.clone();
        assert!(!settings.network_allowed());

        // Selecting a disabled proxy must NOT clear `proxy_unresolved` or dial Direct.
        settings.select_proxy(Some(&id)).unwrap();
        assert!(
            !settings.network_allowed(),
            "selecting a disabled proxy must keep fail-closed network block active"
        );

        // Enabling and selecting it clears the fail-closed block.
        let mut enabled_entry = saved.proxies[0].clone();
        enabled_entry.enabled = true;
        settings.save_proxy(enabled_entry).unwrap();
        settings.select_proxy(Some(&id)).unwrap();
        assert!(settings.network_allowed());

        drop(settings);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn raw_mentions_proxy_handles_unicode_escapes_backslashes_nested_keys_and_whitespace() {
        // Unicode-escaped key name must still trigger the corrupt-settings proxy guard.
        assert!(raw_mentions_proxy(
            br#"{"proxy\u0055rl":"socks5://p:1080","#
        ));
        // Escaped backslash + u0074 must NOT decode into whitespace \t.
        assert!(raw_mentions_proxy(br#"{"proxyUrl":"\\u0074","#));
        // Earlier empty nested key must NOT hide a later real proxyUrl.
        assert!(raw_mentions_proxy(
            br#"{"ignored":{"proxyUrl":""},"proxyUrl":"socks5://p:1080","#
        ));
        // Nested empty array in proxies is non-empty and must trigger guard.
        assert!(raw_mentions_proxy(br#"{"proxies":[[]] "#));
        // Encoded quote inside unrelated string must NOT forge a proxy key.
        assert!(!raw_mentions_proxy(
            br#"{"llmSystemPrompt":"\u0022proxyUrl\u0022:1","#
        ));
        // Whitespace-only proxyUrl (including \f) represents direct connection.
        assert!(!raw_mentions_proxy(br#"{"proxyUrl":" \t\f ","#));
    }

    #[test]
    fn custom_notifications_defaults_true_and_persists_roundtrip() {
        let root = dir(&format!("custom-notify-{}", rand::random::<u64>()));
        let _ = fs::remove_dir_all(&root);
        let settings = Settings::new(root.clone());
        assert!(
            settings.custom_notifications(),
            "custom desktop notifications must default to enabled"
        );

        settings.set_custom_notifications(false).unwrap();
        assert!(!settings.custom_notifications());
        assert!(!Settings::new(root.clone()).custom_notifications());

        // Unrelated setting writes must preserve customNotifications=false on disk.
        let reloaded = Settings::new(root.clone());
        reloaded.set("showSeconds", false).unwrap();
        assert!(!Settings::new(root.clone()).custom_notifications());

        // Re-enabling persists back to true.
        reloaded.set_custom_notifications(true).unwrap();
        assert!(Settings::new(root.clone()).custom_notifications());

        // Legacy file without customNotifications field defaults to true.
        fs::write(root.join(FILE_NAME), br#"{"showSeconds":true}"#).unwrap();
        assert!(Settings::new(root.clone()).custom_notifications());

        // Corrupt file applies in-memory for the session without overwriting disk.
        fs::write(root.join(FILE_NAME), b"{ broken").unwrap();
        let corrupt = Settings::new(root.clone());
        assert!(corrupt.custom_notifications());
        let err = corrupt.set_custom_notifications(false).unwrap_err();
        assert_eq!(err.code, "SETTINGS_UNAVAILABLE");
        assert!(!corrupt.custom_notifications());
        assert_eq!(fs::read(root.join(FILE_NAME)).unwrap(), b"{ broken");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wave_a_atomic_mirrors_track_corrupt_fail_closed_and_streamer_mode() {
        let root = dir(&format!("fast-mirrors-{}", rand::random::<u64>()));
        let _ = fs::remove_dir_all(&root);

        // Missing file -> network allowed, profile media allowed.
        let s = Settings::new(root.clone());
        assert!(s.network_allowed());
        assert!(s.profile_media_allowed());

        // Toggle streamerMode -> profile_media_allowed flips immediately.
        s.set("streamerMode", true).unwrap();
        assert!(s.network_allowed());
        assert!(!s.profile_media_allowed());
        s.set("streamerMode", false).unwrap();
        assert!(s.profile_media_allowed());

        // Corrupt file -> fails closed (network_allowed == false, profile_media_allowed == false).
        fs::write(root.join(FILE_NAME), b"{ corrupt").unwrap();
        let corrupt = Settings::new(root.clone());
        assert!(!corrupt.network_allowed());
        assert!(!corrupt.profile_media_allowed());

        let _ = fs::remove_dir_all(&root);
    }
}

//! Read-only Telegram Stories viewer backend (`stories.*`, Layer 233) with
//! strict Rust-enforced `ghost_stories` view-receipt blocking.

use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use grammers_client::tl;
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerInfo};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;

use crate::error::UiError;
use crate::tg::Telegram;

const MAX_STORY_MEDIA_BYTES: usize = 32 * 1024 * 1024;
const STORY_CHUNK_SIZE: i32 = 512 * 1024;
/// Soft cap on cached story media files per slot so `stories/` cannot grow unbounded.
const MAX_CACHED_STORIES: usize = 64;
/// A staged part only exists during a local blocking write and atomic rename.
/// Keep a wide margin before pruning it so a slow filesystem never loses a
/// live publication, while crash leftovers are eventually reclaimed.
const STORY_PART_STALE_AFTER: Duration = Duration::from_secs(60 * 60);
/// Bound memory used by concurrent story downloads. Each transfer is capped at
/// `MAX_STORY_MEDIA_BYTES` and is published only after the network phase ends.
static STORY_MEDIA_DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

/// RAII handle pinning both the trusted account `cache_dir` and its `stories`
/// child directory so neither can be swapped for a symlink or Windows directory
/// junction — nor converted in-place via `FSCTL_SET_REPARSE_POINT` — across
/// cache lookup, write, rename, and pruning.
#[derive(Debug)]
struct PinnedStoriesDir {
    dir: PathBuf,
    #[cfg(windows)]
    _cache_handle: windows_sys::Win32::Foundation::HANDLE,
    #[cfg(windows)]
    _stories_handle: windows_sys::Win32::Foundation::HANDLE,
    #[cfg(windows)]
    _sentinel_handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for PinnedStoriesDir {}
#[cfg(windows)]
unsafe impl Sync for PinnedStoriesDir {}

#[cfg(windows)]
impl Drop for PinnedStoriesDir {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        unsafe {
            if self._sentinel_handle != INVALID_HANDLE_VALUE && !self._sentinel_handle.is_null() {
                CloseHandle(self._sentinel_handle);
            }
            if self._stories_handle != INVALID_HANDLE_VALUE && !self._stories_handle.is_null() {
                CloseHandle(self._stories_handle);
            }
            if self._cache_handle != INVALID_HANDLE_VALUE && !self._cache_handle.is_null() {
                CloseHandle(self._cache_handle);
            }
        }
    }
}

#[cfg(windows)]
fn check_handle_is_real_dir(handle: windows_sys::Win32::Foundation::HANDLE) -> Result<(), std::io::Error> {
    use std::io::{Error, ErrorKind};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        GetFileInformationByHandle,
    };
    let mut info = unsafe { std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
    if ok == 0 {
        return Err(Error::last_os_error());
    }
    let attrs = info.dwFileAttributes;
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 || attrs & FILE_ATTRIBUTE_DIRECTORY == 0 {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "refusing symlink, junction, or non-directory in stories cache path",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn final_path_for_handle(handle: windows_sys::Win32::Foundation::HANDLE) -> Result<PathBuf, std::io::Error> {
    use std::io::Error;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buf = vec![0u16; 512];
    loop {
        let n = unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0) };
        if n == 0 {
            return Err(Error::last_os_error());
        }
        let n_usize = n as usize;
        if n_usize < buf.len() {
            return Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf[..n_usize])));
        }
        buf.resize(n_usize + 1, 0);
    }
}

#[cfg(windows)]
fn open_pinned_real_dir_win(
    path: &std::path::Path,
) -> Result<(windows_sys::Win32::Foundation::HANDLE, PathBuf), std::io::Error> {
    use std::io::Error;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_READ, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // Omit FILE_SHARE_DELETE so no other process can rename or delete this directory
    // while held. Keep FILE_SHARE_WRITE so NTFS child rename inside `stories/` works;
    // in-place `FSCTL_SET_REPARSE_POINT` is kernel-blocked by holding an un-deletable
    // sentinel file inside `stories/` (NTFS requires empty dir for reparse points).
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(Error::last_os_error());
    }
    if let Err(err) = check_handle_is_real_dir(handle) {
        unsafe { CloseHandle(handle) };
        return Err(err);
    }
    match final_path_for_handle(handle) {
        Ok(final_path) => Ok((handle, final_path)),
        Err(err) => {
            unsafe { CloseHandle(handle) };
            Err(err)
        }
    }
}

#[cfg(windows)]
fn open_pinned_sentinel_win(
    stories_path: &std::path::Path,
    stories_final: &std::path::Path,
) -> Result<windows_sys::Win32::Foundation::HANDLE, std::io::Error> {
    use std::io::{Error, ErrorKind};
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle, OPEN_ALWAYS,
    };

    let sentinel = stories_path.join(".stories-pin.lock");
    let wide: Vec<u16> = sentinel
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // Omit FILE_SHARE_DELETE: while held, `stories` is guaranteed non-empty and NTFS
    // rejects `FSCTL_SET_REPARSE_POINT` on `stories` with ERROR_DIR_NOT_EMPTY.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_HIDDEN | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(Error::last_os_error());
    }
    let mut info = unsafe { std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
    if ok == 0 {
        let err = Error::last_os_error();
        unsafe { CloseHandle(handle) };
        return Err(err);
    }
    if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0 {
        unsafe { CloseHandle(handle) };
        return Err(Error::new(ErrorKind::InvalidData, "invalid stories sentinel"));
    }
    let sentinel_final = match final_path_for_handle(handle) {
        Ok(p) => p,
        Err(err) => {
            unsafe { CloseHandle(handle) };
            return Err(err);
        }
    };
    if sentinel_final.parent() != Some(stories_final) {
        unsafe { CloseHandle(handle) };
        return Err(Error::new(
            ErrorKind::InvalidData,
            "stories sentinel resolved outside pinned stories directory",
        ));
    }
    Ok(handle)
}

impl PinnedStoriesDir {
    fn open(cache_dir: &std::path::Path, create: bool) -> Result<Option<Self>, UiError> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            if create {
                std::fs::create_dir_all(cache_dir)
                    .map_err(|e| UiError::internal(format!("stories cache parent: {e}")))?;
            } else if !cache_dir.exists() {
                return Ok(None);
            }
            let (cache_handle, cache_final) = match open_pinned_real_dir_win(cache_dir) {
                Ok(v) => v,
                Err(e) if !create && e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => {
                    return Err(UiError::new(
                        "INVALID_PATH",
                        format!("untrusted stories cache root: {e}"),
                    ));
                }
            };
            let stories_path = cache_dir.join("stories");
            if create {
                match std::fs::create_dir(&stories_path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => {
                        unsafe { CloseHandle(cache_handle) };
                        return Err(UiError::internal(format!("stories dir create: {e}")));
                    }
                }
            }
            let (stories_handle, stories_final) = match open_pinned_real_dir_win(&stories_path) {
                Ok(v) => v,
                Err(e) if !create && e.kind() == std::io::ErrorKind::NotFound => {
                    unsafe { CloseHandle(cache_handle) };
                    return Ok(None);
                }
                Err(e) => {
                    unsafe { CloseHandle(cache_handle) };
                    return Err(UiError::new(
                        "INVALID_PATH",
                        format!("untrusted stories cache dir: {e}"),
                    ));
                }
            };
            if stories_final.parent() != Some(cache_final.as_path()) {
                unsafe {
                    CloseHandle(stories_handle);
                    CloseHandle(cache_handle);
                }
                return Err(UiError::new(
                    "INVALID_PATH",
                    "stories cache directory escapes account cache root",
                ));
            }
            // Pin an un-deletable sentinel inside `stories` and re-verify `stories_handle`
            // AFTER the sentinel is open so an attacker cannot race an in-place
            // `FSCTL_SET_REPARSE_POINT` on an empty directory between open and sentinel creation.
            let sentinel_handle = match open_pinned_sentinel_win(&stories_path, &stories_final) {
                Ok(h) => h,
                Err(e) => {
                    unsafe {
                        CloseHandle(stories_handle);
                        CloseHandle(cache_handle);
                    }
                    return Err(UiError::new(
                        "INVALID_PATH",
                        format!("failed to pin stories sentinel: {e}"),
                    ));
                }
            };
            if let Err(e) = check_handle_is_real_dir(stories_handle)
                .and_then(|()| check_handle_is_real_dir(cache_handle))
            {
                unsafe {
                    CloseHandle(sentinel_handle);
                    CloseHandle(stories_handle);
                    CloseHandle(cache_handle);
                }
                return Err(UiError::new(
                    "INVALID_PATH",
                    format!("stories cache directory modified into reparse point: {e}"),
                ));
            }
            Ok(Some(Self {
                dir: stories_path,
                _cache_handle: cache_handle,
                _stories_handle: stories_handle,
                _sentinel_handle: sentinel_handle,
            }))
        }
        #[cfg(not(windows))]
        {
            if create {
                std::fs::create_dir_all(cache_dir)
                    .map_err(|e| UiError::internal(format!("stories cache parent: {e}")))?;
            } else if !cache_dir.exists() {
                return Ok(None);
            }
            let cache_meta = match std::fs::symlink_metadata(cache_dir) {
                Ok(m) => m,
                Err(e) if !create && e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(UiError::internal(e.to_string())),
            };
            if !cache_meta.is_dir() || crate::tg::is_link(&cache_meta) {
                return Err(UiError::new(
                    "INVALID_PATH",
                    "untrusted symlink in stories cache root",
                ));
            }
            let stories_path = cache_dir.join("stories");
            if create {
                match std::fs::create_dir(&stories_path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(UiError::internal(e.to_string())),
                }
            }
            let stories_meta = match std::fs::symlink_metadata(&stories_path) {
                Ok(m) => m,
                Err(e) if !create && e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(UiError::internal(e.to_string())),
            };
            if !stories_meta.is_dir() || crate::tg::is_link(&stories_meta) {
                return Err(UiError::new(
                    "INVALID_PATH",
                    "untrusted symlink in stories cache dir",
                ));
            }
            let cache_canon = std::fs::canonicalize(cache_dir)
                .map_err(|e| UiError::internal(e.to_string()))?;
            let stories_canon = std::fs::canonicalize(&stories_path)
                .map_err(|e| UiError::internal(e.to_string()))?;
            if stories_canon.parent() != Some(cache_canon.as_path()) {
                return Err(UiError::new(
                    "INVALID_PATH",
                    "stories cache directory escapes account cache root",
                ));
            }
            Ok(Some(Self { dir: stories_path }))
        }
    }

    fn path(&self) -> &std::path::Path {
        &self.dir
    }
}

fn prune_stories_dir(dir: &std::path::Path, max_files: usize) {
    let Ok(dir_meta) = std::fs::symlink_metadata(dir) else { return };
    if !dir_meta.is_dir() || crate::tg::is_link(&dir_meta) {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut newest: std::collections::BinaryHeap<std::cmp::Reverse<(std::time::SystemTime, PathBuf)>> =
        std::collections::BinaryHeap::with_capacity(max_files.saturating_add(1));
    let now = std::time::SystemTime::now();
    for e in rd.flatten() {
        let p = e.path();
        if p.file_name().is_some_and(is_story_part_name) {
            let Ok(meta) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            let stale = meta.is_file()
                && !crate::tg::is_link(&meta)
                && meta.modified().is_ok_and(|modified| {
                    now.duration_since(modified)
                        .is_ok_and(|age| age >= STORY_PART_STALE_AFTER)
                });
            if stale {
                let _ = std::fs::remove_file(p);
            }
            continue;
        }
        let Some(ext) = p.extension().and_then(|s| s.to_str()) else {
            continue;
        };
        if !matches!(ext, "jpg" | "mp4" | "webm") {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if !meta.is_file() || crate::tg::is_link(&meta) {
            continue;
        }
        if max_files == 0 {
            let _ = std::fs::remove_file(p);
            continue;
        }
        let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if newest.len() < max_files {
            newest.push(std::cmp::Reverse((mtime, p)));
        } else if newest
            .peek()
            .is_some_and(|std::cmp::Reverse((oldest, _))| mtime > *oldest)
        {
            if let Some(std::cmp::Reverse((_, evicted))) = newest.pop() {
                let _ = std::fs::remove_file(evicted);
            }
            newest.push(std::cmp::Reverse((mtime, p)));
        } else {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// Recognizes only parts produced by `publish_story_chunks_blocking`:
/// `<story-media-name>.<pid>.<16-hex-nonce>.part`.
fn is_story_part_name(name: &std::ffi::OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let Some(name) = name.strip_suffix(".part") else {
        return false;
    };
    let Some((name, nonce)) = name.rsplit_once('.') else {
        return false;
    };
    let Some((media, pid)) = name.rsplit_once('.') else {
        return false;
    };
    !media.is_empty()
        && pid.parse::<u32>().is_ok()
        && nonce.len() == 16
        && nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
        && matches!(
            std::path::Path::new(media).extension().and_then(|ext| ext.to_str()),
            Some("jpg" | "mp4" | "webm")
        )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryRow {
    pub id: i32,
    pub peer_id: i64,
    pub date: i32,
    pub expire_date: i32,
    pub caption: String,
    /// `"photo" | "video" | "other"`
    pub kind: String,
    /// File identity can change when an author edits an existing story.
    pub media_key: Option<String>,
    pub duration: i32,
    pub pinned: bool,
    pub close_friends: bool,
    pub noforwards: bool,
    pub out: bool,
    pub views_count: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerStoryGroup {
    pub peer_id: i64,
    pub title: String,
    pub username: Option<String>,
    pub photo_id: Option<String>,
    /// `Some(true)` = archived folder, `Some(false)` = main list, `None` = unknown (fail-closed: hidden from main strip).
    pub archived: Option<bool>,
    /// Effective mute for Archive outline: chat notifications muted OR stories explicitly hidden.
    pub muted: bool,
    /// Telegram `stories_hidden` / hidden-feed membership (hides peer's stories from main strip).
    pub stories_hidden: bool,
    pub max_read_id: i32,
    pub unread_count: usize,
    pub items: Vec<StoryRow>,
}

fn peer_bot_api_id(peer: &tl::enums::Peer) -> i64 {
    crate::chats::dialog_id(PeerId::from(peer.clone()))
}

fn classify_story_media(media: &tl::enums::MessageMedia) -> (&'static str, i32) {
    match media {
        tl::enums::MessageMedia::Photo(_) => ("photo", 0),
        tl::enums::MessageMedia::Document(d) => {
            if let Some(tl::enums::Document::Document(doc)) = &d.document {
                let dur = doc
                    .attributes
                    .iter()
                    .find_map(|a| match a {
                        tl::enums::DocumentAttribute::Video(v) => Some(v.duration.round() as i32),
                        _ => None,
                    })
                    .unwrap_or(0);
                if doc.mime_type.starts_with("video/") || dur > 0 {
                    return ("video", dur.max(0));
                }
            }
            ("other", 0)
        }
        _ => ("other", 0),
    }
}

fn story_media_key(media: &tl::enums::MessageMedia) -> Option<String> {
    match media {
        tl::enums::MessageMedia::Photo(p) => match &p.photo {
            Some(tl::enums::Photo::Photo(photo)) => Some(format!("{}.jpg", photo.id)),
            _ => None,
        },
        tl::enums::MessageMedia::Document(d) => match &d.document {
            Some(tl::enums::Document::Document(doc)) => {
                let ext = if doc.mime_type.contains("webm") { "webm" } else { "mp4" };
                Some(format!("{}.{ext}", doc.id))
            }
            _ => None,
        },
        _ => None,
    }
}

fn story_file_name(peer_id: i64, story_id: i32, key: &str) -> Option<String> {
    let (id, ext) = key.split_once('.')?;
    let id = id.parse::<i64>().ok()?;
    matches!(ext, "jpg" | "webm" | "mp4").then(|| format!("{peer_id}_{story_id}_{id}.{ext}"))
}

// The viewer already chose an image or video element from this version of the feed.
// Telegram can reuse a story ID when the author replaces its media.
fn story_download_name(
    peer_id: i64,
    story_id: i32,
    media: &tl::enums::MessageMedia,
    requested_key: Option<&str>,
) -> Option<String> {
    let key = story_media_key(media)?;
    if requested_key.is_some_and(|requested| requested != key) {
        return None;
    }
    story_file_name(peer_id, story_id, &key)
}

fn map_story_item(peer_id: i64, raw: &tl::enums::StoryItem) -> Option<StoryRow> {
    let tl::enums::StoryItem::Item(item) = raw else {
        return None;
    };
    let (kind, duration) = classify_story_media(&item.media);
    let views_count = item.views.as_ref().map(|v| match v {
        tl::enums::StoryViews::Views(sv) => sv.views_count,
    });
    Some(StoryRow {
        id: item.id,
        peer_id,
        date: item.date,
        expire_date: item.expire_date,
        caption: item.caption.clone().unwrap_or_default(),
        kind: kind.to_owned(),
        media_key: story_media_key(&item.media),
        duration,
        pinned: item.pinned,
        close_friends: item.close_friends,
        noforwards: item.noforwards,
        out: item.out,
        views_count,
    })
}

#[derive(Debug, Clone)]
struct StoryPeerMeta {
    title: String,
    username: Option<String>,
    photo_id: Option<String>,
    stories_hidden: bool,
}

fn user_photo_id(user: &tl::types::User) -> Option<String> {
    match &user.photo {
        Some(tl::enums::UserProfilePhoto::Photo(photo)) => Some(photo.photo_id.to_string()),
        _ => None,
    }
}

fn chat_photo_id(photo: &tl::enums::ChatPhoto) -> Option<String> {
    match photo {
        tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id.to_string()),
        tl::enums::ChatPhoto::Empty => None,
    }
}

fn collect_peer_meta(
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) -> FxHashMap<i64, StoryPeerMeta> {
    let mut map = FxHashMap::default();
    for u in users {
        if let tl::enums::User::User(user) = u {
            let Some(pid) = PeerId::user(user.id) else {
                continue;
            };
            let id = crate::chats::dialog_id(pid);
            let first = user.first_name.as_deref().unwrap_or("").trim();
            let last = user.last_name.as_deref().unwrap_or("").trim();
            let full = match (first.is_empty(), last.is_empty()) {
                (false, false) => format!("{first} {last}"),
                (false, true) => first.to_owned(),
                (true, false) => last.to_owned(),
                (true, true) => user
                    .username
                    .clone()
                    .unwrap_or_else(|| format!("User {}", user.id)),
            };
            map.insert(
                id,
                StoryPeerMeta {
                    title: full,
                    username: user.username.clone(),
                    photo_id: user_photo_id(user),
                    stories_hidden: user.stories_hidden,
                },
            );
        }
    }
    for c in chats {
        match c {
            tl::enums::Chat::Channel(ch) => {
                if let Some(pid) = PeerId::channel(ch.id) {
                    map.insert(
                        crate::chats::dialog_id(pid),
                        StoryPeerMeta {
                            title: ch.title.clone(),
                            username: ch.username.clone(),
                            photo_id: chat_photo_id(&ch.photo),
                            stories_hidden: ch.stories_hidden,
                        },
                    );
                }
            }
            tl::enums::Chat::Chat(chat) => {
                if let Some(pid) = PeerId::chat(chat.id) {
                    map.insert(
                        crate::chats::dialog_id(pid),
                        StoryPeerMeta {
                            title: chat.title.clone(),
                            username: None,
                            photo_id: chat_photo_id(&chat.photo),
                            stories_hidden: false,
                        },
                    );
                }
            }
            _ => {}
        }
    }
    map
}

fn merge_peer_story_batch(
    by_peer: &mut FxHashMap<i64, PeerStoryGroup>,
    peer_stories: &[tl::enums::PeerStories],
    meta_map: &FxHashMap<i64, StoryPeerMeta>,
    from_hidden: bool,
) {
    for ps_enum in peer_stories {
        let tl::enums::PeerStories::Stories(ps) = ps_enum;
        let peer_id = peer_bot_api_id(&ps.peer);
        let max_read_id = ps.max_read_id.unwrap_or(0);
        let mapped: Vec<StoryRow> = ps
            .stories
            .iter()
            .filter_map(|s| map_story_item(peer_id, s))
            .collect();
        if mapped.is_empty() {
            continue;
        }
        let meta = meta_map.get(&peer_id);
        let stories_hidden = from_hidden || meta.is_some_and(|m| m.stories_hidden);

        let entry = by_peer.entry(peer_id).or_insert_with(|| PeerStoryGroup {
            peer_id,
            title: meta
                .map(|m| m.title.clone())
                .unwrap_or_else(|| format!("Peer {peer_id}")),
            username: meta.and_then(|m| m.username.clone()),
            photo_id: meta.and_then(|m| m.photo_id.clone()),
            archived: None,
            muted: stories_hidden,
            stories_hidden,
            max_read_id,
            unread_count: 0,
            items: Vec::new(),
        });

        entry.max_read_id = entry.max_read_id.max(max_read_id);
        entry.stories_hidden |= stories_hidden;
        entry.muted |= stories_hidden;
        if entry.photo_id.is_none() {
            entry.photo_id = meta.and_then(|m| m.photo_id.clone());
        }
        if entry.username.is_none() {
            entry.username = meta.and_then(|m| m.username.clone());
        }
        for row in mapped {
            if let Some(existing) = entry.items.iter_mut().find(|s| s.id == row.id) {
                *existing = row;
            } else {
                entry.items.push(row);
            }
        }
    }
}

async fn fetch_stories_feed(
    client: &grammers_client::Client,
    hidden: bool,
) -> Result<Vec<tl::types::stories::AllStories>, UiError> {
    const MAX_PAGES: usize = 200;
    let mut pages = Vec::new();
    let mut next = false;
    let mut state: Option<String> = None;
    let mut seen_states = FxHashSet::default();

    for page_idx in 0..MAX_PAGES {
        let req = tl::functions::stories::GetAllStories {
            next,
            hidden,
            state: state.clone(),
        };
        let resp = crate::download::timed(
            if hidden { "stories list (hidden)" } else { "stories list" },
            crate::download::METADATA_TIMEOUT,
            async { client.invoke(&req).await.map_err(UiError::from) },
        )
        .await;
        match resp {
            Ok(tl::enums::stories::AllStories::Stories(all)) => {
                let has_more = all.has_more;
                let next_state = all.state.clone();
                pages.push(all);
                if !has_more {
                    return Ok(pages);
                }
                if next_state.is_empty() || !seen_states.insert(next_state.clone()) {
                    tracing::warn!(
                        hidden,
                        pages = page_idx + 1,
                        "stories feed returned repeated or empty pagination state while has_more=true"
                    );
                    return Err(UiError::internal("Неполный ответ пагинации Stories от сервера."));
                }
                if page_idx + 1 == MAX_PAGES {
                    tracing::warn!(
                        hidden,
                        pages = MAX_PAGES,
                        "stories feed exceeded pagination safety cap while has_more=true"
                    );
                    return Err(UiError::internal("Превышен лимит страниц пагинации Stories."));
                }
                next = true;
                state = Some(next_state);
            }
            Ok(tl::enums::stories::AllStories::NotModified(_)) => {
                if pages.is_empty() {
                    return Ok(pages);
                }
                tracing::warn!(
                    hidden,
                    pages = pages.len(),
                    "stories feed returned NotModified on continuation page while has_more=true"
                );
                return Err(UiError::internal("Неполный ответ пагинации Stories от сервера."));
            }
            Err(err) => {
                if pages.is_empty() {
                    return Err(err);
                }
                tracing::warn!(hidden, pages = pages.len(), "stories feed pagination interrupted: {err:?}");
                return Err(err);
            }
        }
    }
    Ok(pages)
}

/// Resolves authoritative `(archived, muted)` flags from Telegram for any story peers
/// missing from the local SQLite dialog cache (e.g. archived channels not yet paged locally).
async fn fetch_remote_dialog_meta(
    handles: &crate::tg::Handles,
    missing_ids: &[i64],
) -> FxHashMap<i64, (bool, bool)> {
    let mut resolved = FxHashMap::default();
    if missing_ids.is_empty() {
        return resolved;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let mut input_peers = Vec::with_capacity(missing_ids.len());
    for &pid in missing_ids {
        if let Ok(peer_ref) = crate::chats::resolve_peer(handles, pid).await {
            input_peers.push(crate::actions::dialog_peer(&peer_ref));
        }
    }
    for chunk in input_peers.chunks(50) {
        let req = tl::functions::messages::GetPeerDialogs {
            peers: chunk.to_vec(),
        };
        let Ok(tl::enums::messages::PeerDialogs::Dialogs(found)) = crate::download::timed(
            "stories peer dialogs",
            crate::download::METADATA_TIMEOUT,
            async { handles.client.invoke(&req).await.map_err(UiError::from) },
        )
        .await
        else {
            continue;
        };
        for dialog_enum in found.dialogs {
            if let tl::enums::Dialog::Dialog(d) = dialog_enum {
                let pid = peer_bot_api_id(&d.peer);
                let archived = d.folder_id == Some(1);
                let tl::enums::PeerNotifySettings::Settings(ns) = d.notify_settings;
                let muted = ns.mute_until.is_some_and(|until| i64::from(until) > now);
                resolved.insert(pid, (archived, muted));
            }
        }
    }
    resolved
}

pub async fn list_stories(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<Vec<PeerStoryGroup>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let main_pages = fetch_stories_feed(&handles.client, false).await?;
    // Hidden/muted stories are best-effort so failures never break the primary feed.
    let hidden_pages = fetch_stories_feed(&handles.client, true).await.unwrap_or_default();

    let mut peer_infos: Vec<PeerInfo> = Vec::new();
    let mut by_peer: FxHashMap<i64, PeerStoryGroup> = FxHashMap::default();

    for (from_hidden, pages) in [(false, &main_pages), (true, &hidden_pages)] {
        for all in pages {
            peer_infos.extend(all.users.iter().cloned().map(PeerInfo::from));
            peer_infos.extend(all.chats.iter().cloned().map(PeerInfo::from));
            let meta = collect_peer_meta(&all.users, &all.chats);
            merge_peer_story_batch(&mut by_peer, &all.peer_stories, &meta, from_hidden);
        }
    }

    if !peer_infos.is_empty() {
        let _ = handles.session.cache_peers(peer_infos).await;
    }

    let peer_ids: Vec<i64> = by_peer.keys().copied().collect();
    // Resolve authoritative `(archived, muted)` directly from Telegram `GetPeerDialogs`
    // first so unverified local placeholder dialog rows never bypass fail-closed filtering.
    // For peers missing from the remote reply, only accept `archived = true` from SQLite
    // (placeholders default to `archived = 0`, so unresolved non-archived rows stay `None`).
    let mut dialog_meta = fetch_remote_dialog_meta(&handles, &peer_ids).await;
    let mut db_muted_only: FxHashMap<i64, bool> = FxHashMap::default();
    let missing_ids: Vec<i64> = peer_ids
        .iter()
        .copied()
        .filter(|pid| !dialog_meta.contains_key(pid))
        .collect();
    if !missing_ids.is_empty() {
        if let Ok(db_meta) = crate::chats::with_db_async(&handles.db, move |conn| {
            crate::store::chats::dialog_story_meta(conn, &missing_ids)
        })
        .await
        {
            for (pid, (db_archived, db_muted)) in db_meta {
                if db_archived {
                    dialog_meta.insert(pid, (true, db_muted));
                } else if db_muted {
                    db_muted_only.insert(pid, true);
                }
            }
        }
    }

    let mut groups: Vec<PeerStoryGroup> = by_peer
        .into_values()
        .filter_map(|mut group| {
            group.items.sort_by_key(|s| s.id);
            if group.items.is_empty() {
                return None;
            }
            if let Some(&(archived, dialog_muted)) = dialog_meta.get(&group.peer_id) {
                group.archived = Some(archived);
                group.muted |= dialog_muted;
            } else if db_muted_only.get(&group.peer_id).copied().unwrap_or(false) {
                group.muted = true;
            }
            group.unread_count = group
                .items
                .iter()
                .filter(|s| s.id > group.max_read_id && !s.out)
                .count();
            Some(group)
        })
        .collect();

    groups.sort_by(|a, b| {
        (b.unread_count > 0)
            .cmp(&(a.unread_count > 0))
            .then_with(|| {
                let ad = a.items.last().map(|s| s.date).unwrap_or(0);
                let bd = b.items.last().map(|s| s.date).unwrap_or(0);
                bd.cmp(&ad)
            })
    });
    Ok(groups)
}

pub async fn peer_stories(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
) -> Result<Vec<StoryRow>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    let resp = crate::download::timed(
        "peer stories",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::stories::GetPeerStories {
                    peer: (&peer).into(),
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    let tl::enums::stories::PeerStories::Stories(wrapper) = resp;
    let tl::enums::PeerStories::Stories(ps) = wrapper.stories;
    let mut items: Vec<StoryRow> = ps
        .stories
        .iter()
        .filter_map(|s| map_story_item(peer_id, s))
        .collect();
    items.sort_by_key(|s| s.id);
    Ok(items)
}

/// A staged file owns its pinned directory until cleanup is complete. This guard
/// is created and dropped only inside `publish_story_chunks_blocking`, never on a
/// Tokio worker or while a network request is in flight.
struct StoryPart {
    path: PathBuf,
    directory: PinnedStoriesDir,
    published: bool,
}

impl Drop for StoryPart {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

async fn download_story_chunks<F, Fut>(
    expected: Option<usize>,
    current: impl Fn() -> bool,
    mut fetch: F,
) -> Result<Option<Vec<u8>>, UiError>
where
    F: FnMut(i64) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<u8>, UiError>>,
{
    let too_big = || UiError::new("FILE_TOO_BIG", "Медиафайл истории превышает лимит 32 МБ");
    let incomplete = || UiError::new("INCOMPLETE_DOWNLOAD", "История загрузилась не полностью");
    if expected.is_some_and(|size| size > MAX_STORY_MEDIA_BYTES) {
        return Err(too_big());
    }
    if !current() || expected == Some(0) {
        return Ok(None);
    }
    // Story files are capped at 32 MiB and concurrency is bounded. Buffering
    // the network result lets us avoid holding the account-directory pin and
    // slot wipe lock across slow Telegram chunk requests.
    let mut contents = Vec::with_capacity(expected.unwrap_or(0));
    loop {
        if !current() {
            return Ok(None);
        }
        let offset = contents.len();
        let bytes = fetch(offset as i64).await?;
        if !current() {
            return Ok(None);
        }
        let len = bytes.len();
        if len > MAX_STORY_MEDIA_BYTES - contents.len() {
            return Err(too_big());
        }
        if expected.is_some_and(|size| contents.len() + len > size) {
            return Err(incomplete());
        }
        if len > 0 {
            contents.extend_from_slice(&bytes);
        }
        if expected == Some(contents.len()) || len < STORY_CHUNK_SIZE as usize {
            break;
        }
    }
    if expected.is_some_and(|size| size != contents.len()) {
        return Err(incomplete());
    }
    if contents.is_empty() {
        return Ok(None);
    }
    Ok(Some(contents))
}

/// Synchronous disk publication. Call only from `spawn_blocking` while holding
/// the slot guard, so cancellation cannot strand a pinned account directory.
fn publish_story_chunks_blocking(
    cache_dir: &std::path::Path,
    name: &str,
    contents: &[u8],
    refresh: bool,
) -> Result<String, UiError> {
    use std::io::Write;
    let pinned = PinnedStoriesDir::open(cache_dir, true)?
        .ok_or_else(|| UiError::internal("failed to pin stories cache directory"))?;
    let final_path = pinned.path().join(name);
    let nonce: u64 = rand::random();
    let part_path = pinned
        .path()
        .join(format!("{name}.{}.{nonce:016x}.part", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part_path)?;
    let mut part = StoryPart {
        path: part_path,
        directory: pinned,
        published: false,
    };
    let write_result = file.write_all(contents).and_then(|()| file.flush());
    drop(file);
    write_result?;

    // Never replace a directory or link in the pinned cache. `rename` on
    // Windows fails when the destination exists, while `config::replace_file`
    // uses MoveFileExW(REPLACE_EXISTING) to retain atomic replacement there.
    match std::fs::symlink_metadata(&final_path) {
        Ok(meta) if !meta.is_file() || crate::tg::is_link(&meta) => {
            return Err(UiError::new("INVALID_PATH", "story cache target is not a regular file"));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    if let Err(err) = crate::config::replace_file(&part.path, &final_path) {
        // On an explicit decoder retry, even a same-length cached file is suspect.
        if refresh {
            return Err(err.into());
        }
        // A concurrent writer may already have published exactly this media.
        let valid_existing = std::fs::symlink_metadata(&final_path)
            .is_ok_and(|m| {
                m.is_file() && !crate::tg::is_link(&m) && m.len() == contents.len() as u64
            });
        if !valid_existing {
            return Err(err.into());
        }
    } else {
        part.published = true;
    }

    if part.published {
        prune_stories_dir(part.directory.path(), MAX_CACHED_STORIES);
    }
    Ok(final_path.to_string_lossy().into_owned())
}

#[cfg(test)]
async fn cached_story_path(
    cache_dir: &std::path::Path,
    peer_id: i64,
    story_id: i32,
    media_key: Option<&str>,
    refresh: bool,
) -> Result<Option<String>, UiError> {
    // Skip the local hit only on explicit retry. Keep the old file until the
    // replacement has been downloaded and validated under the same media key.
    if refresh {
        return Ok(None);
    }
    let cache_dir = cache_dir.to_path_buf();
    let media_key = media_key.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        cached_story_path_blocking(&cache_dir, peer_id, story_id, media_key.as_deref(), false)
    })
    .await
    .map_err(UiError::internal)?
}

fn cached_story_path_blocking(
    cache_dir: &std::path::Path,
    peer_id: i64,
    story_id: i32,
    media_key: Option<&str>,
    refresh: bool,
) -> Result<Option<String>, UiError> {
    if refresh {
        return Ok(None);
    }
    let Some(name) = media_key.and_then(|key| story_file_name(peer_id, story_id, key)) else {
        return Ok(None);
    };
    let Some(pinned) = PinnedStoriesDir::open(cache_dir, false)? else {
        return Ok(None);
    };
    let candidate = pinned.path().join(name);
    let valid = std::fs::symlink_metadata(&candidate).is_ok_and(|meta| {
        meta.is_file()
            && !crate::tg::is_link(&meta)
            && meta.len() > 0
            && meta.len() <= MAX_STORY_MEDIA_BYTES as u64
    });
    Ok(valid.then(|| candidate.to_string_lossy().into_owned()))
}

type StoryMediaFlightKey = (String, u64, i64, i32, Option<String>);
static STORY_MEDIA_FLIGHTS: OnceLock<crate::download::FlightMap<StoryMediaFlightKey, Option<String>>> =
    OnceLock::new();

pub async fn story_media_path(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    story_id: i32,
    media_key: Option<&str>,
    refresh: bool,
) -> Result<Option<String>, UiError> {
    if story_id <= 0 {
        return Ok(None);
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let cache_dir: PathBuf = tg.cache_dir_for(&handles.slot);
    let current = || tg.slot_is_current(&handles.slot, handles.generation);
    // Cache lookup briefly pins the Windows directory handles too. Serialize
    // that open against logout/adopt so a concurrent erase or rename cannot
    // fail while the handle is live.
    let slot_db = tg.lock_slot_db(&handles.slot).await;
    if !current() {
        return Ok(None);
    }
    let target_dir = cache_dir.clone();
    let media_key_owned = media_key.map(str::to_owned);
    let cached = tokio::task::spawn_blocking(move || {
        let _slot_db = slot_db;
        cached_story_path_blocking(
            &target_dir,
            peer_id,
            story_id,
            media_key_owned.as_deref(),
            refresh,
        )
    })
    .await
    .map_err(UiError::internal)??;
    if let Some(path) = cached {
        return Ok(current().then_some(path));
    }
    if refresh {
        return story_media_fetch(tg, &handles, cache_dir, peer_id, story_id, media_key, true).await;
    }
    let key: StoryMediaFlightKey = (
        handles.slot.clone(),
        handles.generation,
        peer_id,
        story_id,
        media_key.map(str::to_owned),
    );
    STORY_MEDIA_FLIGHTS
        .get_or_init(crate::download::FlightMap::new)
        .run(key, || {
            story_media_fetch(tg, &handles, cache_dir, peer_id, story_id, media_key, false)
        })
        .await
}

async fn story_media_fetch(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    cache_dir: PathBuf,
    peer_id: i64,
    story_id: i32,
    media_key: Option<&str>,
    refresh: bool,
) -> Result<Option<String>, UiError> {
    let current = || tg.slot_is_current(&handles.slot, handles.generation);

    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    let resp = crate::download::timed(
        "story media meta",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::stories::GetPeerStories {
                    peer: (&peer).into(),
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    let tl::enums::stories::PeerStories::Stories(wrapper) = resp;
    let tl::enums::PeerStories::Stories(ps) = wrapper.stories;
    let Some(item) = ps.stories.into_iter().find_map(|s| match s {
        tl::enums::StoryItem::Item(it) if it.id == story_id => Some(it),
        _ => None,
    }) else {
        return Ok(None);
    };

    if !current() {
        return Ok(None);
    }
    let Some(name) = story_download_name(peer_id, story_id, &item.media, media_key) else {
        return Ok(None);
    };
    let (location, dc_id, expected) = match item.media {
        tl::enums::MessageMedia::Photo(p) => {
            let Some(tl::enums::Photo::Photo(photo)) = p.photo else {
                return Ok(None);
            };
            let (best_size, expected) = photo
                .sizes
                .iter()
                .rev()
                .find_map(|s| match s {
                    tl::enums::PhotoSize::Size(sz) => Some((sz.r#type.clone(), Some(sz.size))),
                    tl::enums::PhotoSize::Progressive(sz) => {
                        Some((sz.r#type.clone(), sz.sizes.iter().max().copied()))
                    }
                    _ => None,
                })
                .unwrap_or_else(|| ("x".to_owned(), None));
            (
                tl::enums::InputFileLocation::InputPhotoFileLocation(
                    tl::types::InputPhotoFileLocation {
                        id: photo.id,
                        access_hash: photo.access_hash,
                        file_reference: photo.file_reference,
                        thumb_size: best_size,
                    },
                ),
                photo.dc_id,
                expected.filter(|n| *n > 0).map(|n| n as usize),
            )
        }
        tl::enums::MessageMedia::Document(d) => {
            let Some(tl::enums::Document::Document(doc)) = d.document else {
                return Ok(None);
            };
            let expected = usize::try_from(doc.size).map_err(UiError::internal)?;
            (
                tl::enums::InputFileLocation::InputDocumentFileLocation(
                    tl::types::InputDocumentFileLocation {
                        id: doc.id,
                        access_hash: doc.access_hash,
                        file_reference: doc.file_reference,
                        thumb_size: String::new(),
                    },
                ),
                doc.dc_id,
                Some(expected),
            )
        }
        _ => return Ok(None),
    };

    let _permit = STORY_MEDIA_DOWNLOADS
        .acquire()
        .await
        .map_err(UiError::internal)?;
    let Some(contents) = download_story_chunks(expected, current, |offset| {
        let req = tl::functions::upload::GetFile {
            precise: true,
            cdn_supported: false,
            location: location.clone(),
            offset,
            limit: STORY_CHUNK_SIZE,
        };
        let client = &handles.client;
        async move {
            let chunk =
                crate::download::timed("story media chunk", Duration::from_secs(20), async {
                    client
                        .invoke_in_dc(dc_id, &req)
                        .await
                        .map_err(UiError::from)
                })
                .await?;
            let tl::enums::upload::File::File(f) = chunk else {
                return Err(UiError::new(
                    "MEDIA_CDN_REDIRECT",
                    "CDN redirect unsupported",
                ));
            };
            Ok(f.bytes)
        }
    })
    .await?
    else {
        return Ok(None);
    };

    // The network phase owns no pin or per-slot filesystem lock. Serialize only
    // the bounded local publication against logout/adopt and move the owned lock
    // into the blocking task so aborting this future cannot race account cleanup.
    let slot_db = tg.lock_slot_db(&handles.slot).await;
    if !current() {
        return Ok(None);
    }
    let target_dir = cache_dir;
    let generation = tg.slot_generation_guard(&handles.slot, handles.generation);
    let path = tokio::task::spawn_blocking(move || {
        let _slot_db = slot_db;
        match generation.run_if_current(|| {
            publish_story_chunks_blocking(&target_dir, &name, &contents, refresh)
        }) {
            Some(result) => result.map(Some),
            None => Ok(None),
        }
    })
    .await
    .map_err(UiError::internal)??;
    Ok(path.filter(|_| current()))
}

/// Returns `true` if a read receipt was sent to Telegram, or `false` if blocked
/// by Rust-enforced `ghost_stories` stealth mode.
pub async fn mark_stories_read(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    max_id: i32,
) -> Result<bool, UiError> {
    if max_id <= 0 {
        return Ok(false);
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    if !should_send_story_read_receipt(&tg.settings) {
        return Ok(false);
    }
    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    // Re-check policy immediately after async resolve_peer to prevent TOCTOU race
    // if user enables `ghost_stories` (or settings become corrupt) mid-flight.
    if !should_send_story_read_receipt(&tg.settings) {
        return Ok(false);
    }
    let _ = crate::download::timed(
        "stories mark read",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::stories::ReadStories {
                    peer: (&peer).into(),
                    max_id,
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    crate::actions::schedule_send_offline(tg, &handles);
    Ok(true)
}

fn should_send_story_read_receipt(settings: &crate::settings::Settings) -> bool {
    !settings.snapshot().ghost_stories
}

#[cfg(test)]
mod tests {
    use super::*;

    fn story_cache_for_test() -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "alpha-story-chunks-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir(&root).unwrap();
        root
    }

    fn assert_no_story_parts(root: &std::path::Path) {
        let dir = root.join("stories");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            assert!(!dir.exists());
            return;
        };
        assert!(!entries
            .flatten()
            .any(|e| e.path().extension().is_some_and(|ext| ext == "part")));
    }

    async fn cache_story_chunks<F, Fut>(
        root: PathBuf,
        name: String,
        expected: Option<usize>,
        refresh: bool,
        current: impl Fn() -> bool,
        fetch: F,
    ) -> Result<Option<String>, UiError>
    where
        F: FnMut(i64) -> Fut,
        Fut: std::future::Future<Output = Result<Vec<u8>, UiError>>,
    {
        let Some(contents) = download_story_chunks(expected, current, fetch).await? else {
            return Ok(None);
        };
        let path = tokio::task::spawn_blocking(move || {
            publish_story_chunks_blocking(&root, &name, &contents, refresh)
        })
        .await
        .map_err(UiError::internal)??;
        Ok(Some(path))
    }

    #[tokio::test]
    async fn explicit_story_refresh_replaces_only_a_completed_download() {
        let root = story_cache_for_test();
        let open = || PinnedStoriesDir::open(&root, true).unwrap().unwrap();
        let name = "1_2_3.mp4";
        let path = open().path().join(name);
        std::fs::write(&path, b"bad").unwrap();
        let lookup = |refresh| cached_story_path(&root, 1, 2, Some("3.mp4"), refresh);
        assert_eq!(lookup(false).await.unwrap(), Some(path.to_string_lossy().into_owned()));
        assert!(lookup(true).await.unwrap().is_none());
        let fetch = |bytes: Vec<u8>| {
            cache_story_chunks(root.clone(), name.into(), Some(3), true, || true, move |_| {
                std::future::ready(Ok(bytes.clone()))
            })
        };
        let error = fetch(vec![1]).await.unwrap_err();
        assert_eq!(error.code, "INCOMPLETE_DOWNLOAD");
        assert_eq!(std::fs::read(&path).unwrap(), b"bad");
        assert_no_story_parts(&root);
        let replaced = fetch(vec![1, 2, 3]).await.unwrap();
        assert_eq!(replaced.as_deref(), path.to_str());
        assert_eq!(lookup(false).await.unwrap(), replaced);
        assert_eq!(std::fs::read(path).unwrap(), [1, 2, 3]);
        assert_no_story_parts(&root);
        remove_story_cache(&root).await;
    }

    #[tokio::test]
    async fn story_chunks_stop_at_exact_declared_size_and_publish_complete_contents() {
        let root = story_cache_for_test();
        let mut offsets = Vec::new();
        let n = STORY_CHUNK_SIZE as usize;
        let path = cache_story_chunks(
            root.clone(),
            "1_2_3.mp4".into(),
            Some(2 * n),
            false,
            || true,
            |offset| {
                offsets.push(offset);
                assert!(offset < (2 * n) as i64);
                std::future::ready(Ok(vec![if offset == 0 { 1 } else { 2 }; n]))
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(offsets, [0, n as i64]);
        let bytes = std::fs::read(path).unwrap();
        assert_eq!(bytes.len(), n * 2);
        assert!(bytes[..n].iter().all(|&b| b == 1));
        assert!(bytes[n..].iter().all(|&b| b == 2));
        assert_no_story_parts(&root);
        remove_story_cache(&root).await;
    }

    async fn remove_story_cache(root: &std::path::Path) {
        // Cleanup may briefly wait for a platform directory pin to be dropped.
        for _ in 0..100 {
            if std::fs::remove_dir_all(root).is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!root.exists());
    }

    #[tokio::test]
    async fn story_chunks_reject_short_long_or_oversized_downloads_without_replacing_media() {
        let root = story_cache_for_test();
        for (declared, len, code) in [
            (8, 2, "INCOMPLETE_DOWNLOAD"),
            (1, 2, "INCOMPLETE_DOWNLOAD"),
            (MAX_STORY_MEDIA_BYTES + 1, 0, "FILE_TOO_BIG"),
        ] {
            let pinned = PinnedStoriesDir::open(&root, true).unwrap().unwrap();
            let path = pinned.path().join("1_2_3.mp4");
            std::fs::write(&path, b"original").unwrap();
            let err = cache_story_chunks(
                root.clone(),
                "1_2_3.mp4".into(),
                Some(declared),
                true,
                || true,
                |_| {
                    assert_ne!(len, 0, "oversize must be rejected before fetching");
                    std::future::ready(Ok(vec![0; len]))
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, code);
            assert_eq!(std::fs::read(path).unwrap(), b"original");
            assert_no_story_parts(&root);
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn story_chunks_discard_a_late_reply_and_remove_part_on_abort_or_network_error() {
        let root = story_cache_for_test();
        let current = std::cell::Cell::new(true);
        let name = "1_2_3.mp4";
        let late = cache_story_chunks(
            root.clone(),
            name.into(),
            None,
            false,
            || current.get(),
            |_| {
                current.set(false);
                std::future::ready(Ok(vec![2; 7]))
            },
        )
        .await
        .unwrap();
        assert!(late.is_none());
        assert!(!root.join("stories").exists());
        let result = cache_story_chunks(
            root.clone(),
            name.into(),
            None,
            false,
            || true,
            |offset| async move {
                if offset > 0 {
                    return Err(UiError::new("NETWORK", "offline"));
                }
                Ok(vec![3; STORY_CHUNK_SIZE as usize])
            },
        )
        .await;
        assert_eq!(result.unwrap_err().code, "NETWORK");
        assert!(!root.join("stories").exists());
        assert_no_story_parts(&root);
        let ready = std::sync::Arc::new(tokio::sync::Notify::new());
        let signal = ready.clone();
        let task = tokio::spawn(cache_story_chunks(
            root.clone(),
            name.into(),
            None,
            false,
            || true,
            move |offset| {
                let signal = signal.clone();
                async move {
                    if offset == 0 {
                        return Ok(vec![4; STORY_CHUNK_SIZE as usize]);
                    }
                    signal.notify_one();
                    std::future::pending().await
                }
            },
        ));
        tokio::time::timeout(Duration::from_secs(10), ready.notified())
            .await
            .unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(!root.join("stories").exists());
        assert!(!root.join("stories").join(name).exists());
        assert_no_story_parts(&root);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ghost_stories_blocks_read_receipt_and_fails_closed() {
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_stories_ghost_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let settings = crate::settings::Settings::new(dir.clone());
        assert!(should_send_story_read_receipt(&settings), "default opt-in off allows read");
        settings.set("ghost_stories", true).unwrap();
        assert!(!should_send_story_read_receipt(&settings), "ghost_stories suppresses read receipt");

        // Corrupt file must fail closed (`ghost_stories = true`).
        std::fs::write(dir.join("settings.json"), b"{broken").unwrap();
        let corrupt = crate::settings::Settings::new(dir.clone());
        assert!(!should_send_story_read_receipt(&corrupt), "corrupt settings must suppress story view");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classifies_story_media_maps_items_and_prunes_cache_skipping_partials() {
        assert_eq!(classify_story_media(&tl::enums::MessageMedia::Empty), ("other", 0));
        let vid_doc = tl::enums::MessageMedia::Document(tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: true,
            round: false,
            voice: false,
            document: Some(tl::enums::Document::Document(tl::types::Document {
                id: 77,
                access_hash: 1,
                file_reference: vec![],
                date: 100,
                mime_type: "video/mp4".to_owned(),
                size: 1024,
                thumbs: None,
                video_thumbs: None,
                dc_id: 2,
                attributes: vec![tl::enums::DocumentAttribute::Video(
                    tl::types::DocumentAttributeVideo {
                        round_message: false,
                        supports_streaming: true,
                        nosound: false,
                        duration: 14.6,
                        w: 720,
                        h: 1280,
                        preload_prefix_size: None,
                        video_start_ts: None,
                        video_codec: None,
                    },
                )],
            })),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        });
        assert_eq!(classify_story_media(&vid_doc), ("video", 15));
        let download = |key| story_download_name(123, 9, &vid_doc, key);
        assert_eq!(download(None).as_deref(), Some("123_9_77.mp4"));
        assert_eq!(download(Some("77.mp4")), download(None));
        assert_eq!(download(Some("77.jpg")), None);
        assert_eq!(download(Some("78.mp4")), None);

        let raw_item = tl::enums::StoryItem::Item(Box::new(tl::types::StoryItem {
            pinned: true,
            public: true,
            close_friends: false,
            min: false,
            noforwards: true,
            edited: false,
            contacts: false,
            selected_contacts: false,
            out: false,
            id: 9,
            date: 1000,
            from_id: None,
            fwd_from: None,
            expire_date: 2000,
            caption: Some("Hello story".to_owned()),
            entities: None,
            media: vid_doc,
            media_areas: None,
            privacy: None,
            views: Some(tl::enums::StoryViews::Views(tl::types::StoryViews {
                has_viewers: false,
                views_count: 42,
                forwards_count: None,
                reactions: None,
                reactions_count: None,
                recent_viewers: None,
            })),
            sent_reaction: None,
            albums: None,
            music: None,
        }));
        let mapped = map_story_item(123, &raw_item).unwrap();
        assert_eq!(mapped.id, 9);
        assert_eq!(mapped.kind, "video");
        assert_eq!(mapped.duration, 15);
        assert_eq!(mapped.media_key.as_deref(), Some("77.mp4"));
        assert_ne!(super::story_file_name(123, 9, "77.mp4"), super::story_file_name(123, 9, "78.mp4"));
        assert_eq!(super::story_file_name(123, 9, "-77.jpg").as_deref(), Some("123_9_-77.jpg"));
        assert!(super::story_file_name(123, 9, "../1.jpg").is_none());
        assert!(super::story_file_name(123, 9, "77.jpg/../1.jpg").is_none());
        assert_eq!(mapped.views_count, Some(42));
        assert!(mapped.pinned && mapped.noforwards);

        assert!(map_story_item(123, &tl::enums::StoryItem::Deleted(tl::types::StoryItemDeleted { id: 1 })).is_none());

        // Fresh `.part` files remain in place while a local publication is active.
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_stories_prune_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let part = dir.join("1_9.77.jpg.123.000000000000abcd.part");
        std::fs::write(&part, b"tmp").unwrap();
        for i in 0..5 {
            std::fs::write(dir.join(format!("1_{i}.jpg")), b"img").unwrap();
        }
        prune_stories_dir(&dir, 3);
        assert!(part.exists(), "a fresh staged publication must be kept");
        let kept = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("jpg"))
            .count();
        assert_eq!(kept, 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prunes_only_stale_regular_story_parts() {
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_stories_part_prune_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let old = dir.join("1_9_77.jpg.123.000000000000abcd.part");
        let fresh = dir.join("1_9_78.jpg.123.000000000000abce.part");
        let malformed = dir.join("1_9_79.jpg.123.abcf.part");
        for path in [&old, &fresh, &malformed] {
            std::fs::write(path, b"part").unwrap();
        }
        let stale_time = std::time::SystemTime::now()
            .checked_sub(STORY_PART_STALE_AFTER + Duration::from_secs(60))
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&old)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(stale_time))
            .unwrap();

        #[cfg(unix)]
        let symlink_part = {
            use std::os::unix::fs::symlink;
            let target = dir.join("stale-target.jpg");
            std::fs::write(&target, b"target").unwrap();
            std::fs::File::open(&target)
                .unwrap()
                .set_times(std::fs::FileTimes::new().set_modified(stale_time))
                .unwrap();
            let link = dir.join("1_9_80.jpg.123.000000000000abcf.part");
            symlink(&target, &link).unwrap();
            link
        };

        prune_stories_dir(&dir, MAX_CACHED_STORIES);

        assert!(!old.exists(), "crash-orphaned parts older than the retention window are removed");
        assert!(fresh.exists(), "fresh publication parts remain available");
        assert!(malformed.exists(), "unrecognized temporary files are untouched");
        #[cfg(unix)]
        assert!(symlink_part.exists(), "a symlink is never removed as a cached part");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pinned_stories_dir_blocks_reparse_point_and_allows_child_io() {
        let root = std::env::temp_dir().join(format!(
            "project_alpha_stories_pin_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let cache_dir = root.join("cache");
        let outside = root.join("outside");
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        // Normal pin creates `stories/`, allows child write/rename/prune, and blocks renaming `stories/` while pinned.
        {
            let pinned = PinnedStoriesDir::open(&cache_dir, true).unwrap().unwrap();
            let tmp = pinned.path().join("1_1.part");
            let dst = pinned.path().join("1_1.jpg");
            std::fs::write(&tmp, b"ok").unwrap();
            std::fs::rename(&tmp, &dst).unwrap();
            assert!(dst.is_file());
            #[cfg(windows)]
            {
                let renamed = cache_dir.join("stories_moved");
                assert!(
                    std::fs::rename(pinned.path(), &renamed).is_err(),
                    "pinned stories dir must not be renameable/swappable while held"
                );
                // Attempt an in-place `FSCTL_SET_REPARSE_POINT` (junction creation) while
                // `pinned` is held on an otherwise-empty `stories/` dir (after pruning `dst`):
                // MUST fail because `.stories-pin.lock` keeps `stories/` non-empty and un-deletable!
                prune_stories_dir(pinned.path(), 0);
                assert!(!dst.exists());
                use std::os::windows::ffi::OsStrExt;
                use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
                use windows_sys::Win32::Storage::FileSystem::{
                    CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
                    FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
                };
                #[link(name = "kernel32")]
                unsafe extern "system" {
                    fn DeviceIoControl(
                        h_device: HANDLE,
                        dw_io_control_code: u32,
                        lp_in_buffer: *const core::ffi::c_void,
                        n_in_buffer_size: u32,
                        lp_out_buffer: *mut core::ffi::c_void,
                        n_out_buffer_size: u32,
                        lp_bytes_returned: *mut u32,
                        lp_overlapped: *mut core::ffi::c_void,
                    ) -> i32;
                }
                const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
                const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
                let dir_wide: Vec<u16> = pinned
                    .path()
                    .as_os_str()
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let write_handle = unsafe {
                    CreateFileW(
                        dir_wide.as_ptr(),
                        FILE_GENERIC_WRITE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                        std::ptr::null_mut(),
                    )
                };
                if write_handle != INVALID_HANDLE_VALUE {
                    // Build a valid mount-point reparse buffer pointing at `\??\<outside>`.
                    let subst: Vec<u16> = format!("\\??\\{}", outside.display())
                        .encode_utf16()
                        .collect();
                    let print: Vec<u16> = outside.as_os_str().encode_wide().collect();
                    let subst_bytes = (subst.len() * 2) as u16;
                    let print_bytes = (print.len() * 2) as u16;
                    let data_len = 8u16 + subst_bytes + 2 + print_bytes + 2;
                    let mut buf = Vec::with_capacity(8 + data_len as usize);
                    buf.extend_from_slice(&IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
                    buf.extend_from_slice(&data_len.to_le_bytes());
                    buf.extend_from_slice(&0u16.to_le_bytes());
                    buf.extend_from_slice(&0u16.to_le_bytes());
                    buf.extend_from_slice(&subst_bytes.to_le_bytes());
                    buf.extend_from_slice(&(subst_bytes + 2).to_le_bytes());
                    buf.extend_from_slice(&print_bytes.to_le_bytes());
                    for u in subst {
                        buf.extend_from_slice(&u.to_le_bytes());
                    }
                    buf.extend_from_slice(&0u16.to_le_bytes());
                    for u in print {
                        buf.extend_from_slice(&u.to_le_bytes());
                    }
                    buf.extend_from_slice(&0u16.to_le_bytes());
                    let mut returned = 0u32;
                    let ok = unsafe {
                        DeviceIoControl(
                            write_handle,
                            FSCTL_SET_REPARSE_POINT,
                            buf.as_ptr().cast(),
                            buf.len() as u32,
                            std::ptr::null_mut(),
                            0,
                            &mut returned,
                            std::ptr::null_mut(),
                        )
                    };
                    unsafe { CloseHandle(write_handle) };
                    assert_eq!(
                        ok, 0,
                        "in-place FSCTL_SET_REPARSE_POINT must fail while PinnedStoriesDir holds sentinel"
                    );
                }
                // Concurrent read-pin (second story fetch) MUST still succeed cleanly.
                let pinned2 = PinnedStoriesDir::open(&cache_dir, false).unwrap().unwrap();
                drop(pinned2);
            }
            #[cfg(not(windows))]
            {
                prune_stories_dir(pinned.path(), 0);
                assert!(!dst.exists());
            }
        }

        // Replace `stories` with a directory junction on Windows and verify rejection.
        #[cfg(windows)]
        {
            std::fs::remove_dir_all(cache_dir.join("stories")).unwrap();
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &cache_dir.join("stories").to_string_lossy(),
                    &outside.to_string_lossy(),
                ])
                .status()
                .unwrap();
            assert!(status.success(), "mklink /J should succeed in temp dir");
            std::fs::write(outside.join("keep.jpg"), b"precious").unwrap();
            assert_eq!(
                PinnedStoriesDir::open(&cache_dir, false).unwrap_err().code,
                "INVALID_PATH"
            );
            assert_eq!(
                PinnedStoriesDir::open(&cache_dir, true).unwrap_err().code,
                "INVALID_PATH"
            );
            prune_stories_dir(&cache_dir.join("stories"), 0);
            assert!(outside.join("keep.jpg").exists(), "junction target must never be pruned");
            let _ = std::fs::remove_dir(cache_dir.join("stories"));
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn collect_peer_meta_extracts_photo_id_and_stories_hidden_and_merges_batches() {
        let channel = tl::enums::Chat::Channel(tl::types::Channel {
            creator: false,
            left: false,
            broadcast: true,
            verified: false,
            megagroup: false,
            restricted: false,
            signatures: false,
            min: false,
            scam: false,
            has_link: false,
            has_geo: false,
            slowmode_enabled: false,
            call_active: false,
            call_not_empty: false,
            fake: false,
            gigagroup: false,
            noforwards: false,
            join_to_send: false,
            join_request: false,
            forum: false,
            stories_hidden: true,
            stories_hidden_min: false,
            stories_unavailable: false,
            signature_profiles: false,
            autotranslation: false,
            broadcast_messages_allowed: false,
            monoforum: false,
            forum_tabs: false,
            in_news: false,
            forum_sidebar: false,
            id: 4242,
            access_hash: Some(99),
            title: "HiddenChan".to_owned(),
            username: Some("hiddenchan".to_owned()),
            photo: tl::enums::ChatPhoto::Photo(tl::types::ChatPhoto {
                has_video: false,
                photo_id: 777_888,
                stripped_thumb: None,
                dc_id: 2,
            }),
            date: 100,
            restriction_reason: None,
            admin_rights: None,
            banned_rights: None,
            default_banned_rights: None,
            participants_count: None,
            usernames: None,
            stories_max_id: None,
            color: None,
            profile_color: None,
            emoji_status: None,
            level: None,
            subscription_until_date: None,
            bot_verification_icon: None,
            send_paid_messages_stars: None,
            linked_monoforum_id: None,
            linked_community_id: None,
            pinned_msg_id: None,
        });
        let meta = collect_peer_meta(&[], &[channel]);
        let ch_id = crate::chats::dialog_id(PeerId::channel(4242).unwrap());
        let entry = meta.get(&ch_id).expect("channel meta present");
        assert_eq!(entry.title, "HiddenChan");
        assert_eq!(entry.photo_id.as_deref(), Some("777888"));
        assert!(entry.stories_hidden);

        let story = tl::enums::StoryItem::Item(Box::new(tl::types::StoryItem {
            pinned: false,
            public: true,
            close_friends: false,
            min: false,
            noforwards: false,
            edited: false,
            contacts: false,
            selected_contacts: false,
            out: false,
            id: 10,
            date: 500,
            from_id: None,
            fwd_from: None,
            expire_date: 9999,
            caption: None,
            entities: None,
            media: tl::enums::MessageMedia::Empty,
            media_areas: None,
            privacy: None,
            views: None,
            sent_reaction: None,
            albums: None,
            music: None,
        }));
        let ps = tl::enums::PeerStories::Stories(tl::types::PeerStories {
            peer: tl::enums::Peer::Channel(tl::types::PeerChannel { channel_id: 4242 }),
            max_read_id: Some(5),
            stories: vec![story],
        });
        let mut by_peer = FxHashMap::default();
        merge_peer_story_batch(&mut by_peer, std::slice::from_ref(&ps), &meta, false);
        merge_peer_story_batch(&mut by_peer, &[ps], &meta, true);
        let merged = by_peer.get(&ch_id).expect("merged peer group");
        assert_eq!(merged.items.len(), 1);
        assert_eq!(merged.photo_id.as_deref(), Some("777888"));
        assert!(merged.stories_hidden);
        assert!(merged.muted);
    }
}

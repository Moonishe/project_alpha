//! Read-only Telegram Stories viewer backend (`stories.*`, Layer 233) with
//! strict Rust-enforced `ghost_stories` view-receipt blocking.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use grammers_client::tl;
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerInfo};
use serde::Serialize;

use crate::error::UiError;
use crate::tg::Telegram;

const MAX_STORY_MEDIA_BYTES: usize = 32 * 1024 * 1024;
const STORY_CHUNK_SIZE: i32 = 512 * 1024;
/// Soft cap on cached story media files per slot so `stories/` cannot grow unbounded.
const MAX_CACHED_STORIES: usize = 64;

fn prune_stories_dir(dir: &std::path::Path, max_files: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let ext = p.extension().and_then(|s| s.to_str())?;
            if !matches!(ext, "jpg" | "mp4" | "webm") {
                return None;
            }
            let meta = std::fs::symlink_metadata(&p).ok()?;
            if !meta.is_file() || crate::tg::is_link(&meta) {
                return None;
            }
            let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            Some((mtime, p))
        })
        .collect();
    if files.len() <= max_files {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let drop_n = files.len() - max_files;
    for (_, p) in files.into_iter().take(drop_n) {
        let _ = std::fs::remove_file(p);
    }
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
        duration,
        pinned: item.pinned,
        close_friends: item.close_friends,
        noforwards: item.noforwards,
        out: item.out,
        views_count,
    })
}

fn collect_peer_labels(
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) -> HashMap<i64, (String, Option<String>)> {
    let mut map = HashMap::new();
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
            map.insert(id, (full, user.username.clone()));
        }
    }
    for c in chats {
        match c {
            tl::enums::Chat::Channel(ch) => {
                if let Some(pid) = PeerId::channel(ch.id) {
                    map.insert(crate::chats::dialog_id(pid), (ch.title.clone(), ch.username.clone()));
                }
            }
            tl::enums::Chat::Chat(chat) => {
                if let Some(pid) = PeerId::chat(chat.id) {
                    map.insert(crate::chats::dialog_id(pid), (chat.title.clone(), None));
                }
            }
            _ => {}
        }
    }
    map
}

pub async fn list_stories(
    tg: &Telegram,
    slot: Option<&str>,
) -> Result<Vec<PeerStoryGroup>, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let resp = crate::download::timed(
        "stories list",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::stories::GetAllStories {
                    next: false,
                    hidden: false,
                    state: None,
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;

    let tl::enums::stories::AllStories::Stories(all) = resp else {
        return Ok(Vec::new());
    };
    let peer_infos: Vec<PeerInfo> = all
        .users
        .iter()
        .cloned()
        .map(PeerInfo::from)
        .chain(all.chats.iter().cloned().map(PeerInfo::from))
        .collect();
    if !peer_infos.is_empty() {
        let _ = handles.session.cache_peers(peer_infos).await;
    }
    let labels = collect_peer_labels(&all.users, &all.chats);
    let mut groups = Vec::new();
    for ps_enum in &all.peer_stories {
        let tl::enums::PeerStories::Stories(ps) = ps_enum;
        let peer_id = peer_bot_api_id(&ps.peer);
        let max_read_id = ps.max_read_id.unwrap_or(0);
        let mut items: Vec<StoryRow> = ps
            .stories
            .iter()
            .filter_map(|s| map_story_item(peer_id, s))
            .collect();
        items.sort_by_key(|s| s.id);
        if items.is_empty() {
            continue;
        }
        let unread_count = items.iter().filter(|s| s.id > max_read_id && !s.out).count();
        let (title, username) = labels
            .get(&peer_id)
            .cloned()
            .unwrap_or_else(|| (format!("Peer {peer_id}"), None));
        groups.push(PeerStoryGroup {
            peer_id,
            title,
            username,
            max_read_id,
            unread_count,
            items,
        });
    }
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

pub async fn story_media_path(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    story_id: i32,
) -> Result<Option<String>, UiError> {
    if story_id <= 0 {
        return Ok(None);
    }
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let dir: PathBuf = tg.cache_dir_for(&handles.slot).join("stories");
    for ext in ["jpg", "mp4", "webm"] {
        let candidate = dir.join(format!("{peer_id}_{story_id}.{ext}"));
        if let Ok(meta) = tokio::fs::symlink_metadata(&candidate).await {
            if meta.is_file() && !meta.file_type().is_symlink() && !crate::tg::is_link(&meta) && meta.len() > 0 {
                return Ok(Some(candidate.to_string_lossy().into_owned()));
            }
        }
    }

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

    let (location, dc_id, ext) = match item.media {
        tl::enums::MessageMedia::Photo(p) => {
            let Some(tl::enums::Photo::Photo(photo)) = p.photo else {
                return Ok(None);
            };
            let best_size = photo
                .sizes
                .iter()
                .rev()
                .find_map(|s| match s {
                    tl::enums::PhotoSize::Size(sz) => Some(sz.r#type.clone()),
                    tl::enums::PhotoSize::Progressive(sz) => Some(sz.r#type.clone()),
                    _ => None,
                })
                .unwrap_or_else(|| "x".to_owned());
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
                "jpg",
            )
        }
        tl::enums::MessageMedia::Document(d) => {
            let Some(tl::enums::Document::Document(doc)) = d.document else {
                return Ok(None);
            };
            if doc.size as usize > MAX_STORY_MEDIA_BYTES {
                return Err(UiError::new(
                    "FILE_TOO_BIG",
                    "медиафайл Story превышает лимит 32 МБ",
                ));
            }
            let ext = if doc.mime_type.contains("webm") {
                "webm"
            } else {
                "mp4"
            };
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
                ext,
            )
        }
        _ => return Ok(None),
    };

    let _ = tokio::fs::create_dir_all(&dir).await;
    let mut bytes = Vec::new();
    let mut offset = 0i64;
    loop {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return Ok(None);
        }
        let req = tl::functions::upload::GetFile {
            precise: true,
            cdn_supported: false,
            location: location.clone(),
            offset,
            limit: STORY_CHUNK_SIZE,
        };
        let chunk = crate::download::timed("story media chunk", Duration::from_secs(20), async {
            handles
                .client
                .invoke_in_dc(dc_id, &req)
                .await
                .map_err(UiError::from)
        })
        .await?;
        let tl::enums::upload::File::File(f) = chunk else {
            return Err(UiError::new("MEDIA_CDN_REDIRECT", "CDN redirect unsupported"));
        };
        if f.bytes.is_empty() {
            break;
        }
        if bytes.len() + f.bytes.len() > MAX_STORY_MEDIA_BYTES {
            return Err(UiError::new(
                "FILE_TOO_BIG",
                "медиафайл Story превышает лимит 32 МБ",
            ));
        }
        let n = f.bytes.len();
        bytes.extend_from_slice(&f.bytes);
        offset += n as i64;
        if (n as i32) < STORY_CHUNK_SIZE {
            break;
        }
    }
    if bytes.is_empty() {
        return Ok(None);
    }
    let final_path = dir.join(format!("{peer_id}_{story_id}.{ext}"));
    let mut nonce = [0u8; 8];
    rand::fill(&mut nonce);
    let tmp_path = dir.join(format!(
        "{peer_id}_{story_id}.{}.{:016x}.{ext}.part",
        std::process::id(),
        u64::from_le_bytes(nonce),
    ));
    {
        use tokio::io::AsyncWriteExt;
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .await
            .map_err(|e| UiError::internal(e.to_string()))?;
        if let Err(e) = file.write_all(&bytes).await.and_then(|()| Ok(())) {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(UiError::internal(e.to_string()));
        }
        if let Err(e) = file.flush().await {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(UiError::internal(e.to_string()));
        }
    }
    if let Err(err) = tokio::fs::rename(&tmp_path, &final_path).await {
        if final_path.is_file() {
            let _ = tokio::fs::remove_file(&tmp_path).await;
        } else {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(UiError::internal(err.to_string()));
        }
    } else {
        let dir_owned = dir.clone();
        tokio::task::spawn_blocking(move || prune_stories_dir(&dir_owned, MAX_CACHED_STORIES));
    }
    Ok(Some(final_path.to_string_lossy().into_owned()))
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
    !settings.get().ghost_stories
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(mapped.views_count, Some(42));
        assert!(mapped.pinned && mapped.noforwards);

        assert!(map_story_item(123, &tl::enums::StoryItem::Deleted(tl::types::StoryItemDeleted { id: 1 })).is_none());

        // `prune_stories_dir` keeps `max_files` media files and ignores `.part` files.
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_stories_prune_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let part = dir.join("1_9.1.abcd.jpg.part");
        std::fs::write(&part, b"tmp").unwrap();
        for i in 0..5 {
            std::fs::write(dir.join(format!("1_{i}.jpg")), b"img").unwrap();
        }
        prune_stories_dir(&dir, 3);
        assert!(part.exists(), ".part file must not be pruned");
        let kept = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("jpg"))
            .count();
        assert_eq!(kept, 3);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

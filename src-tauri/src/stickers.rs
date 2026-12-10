use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use grammers_client::tl;
use serde::Serialize;
use tauri::State;

use crate::actions::generate_random_ids;
use crate::error::UiError;
use crate::media;
use crate::tg::Telegram;

const MAX_PICKER_DOCS: usize = 1200;
const MAX_PICKER_DOC_SOURCES: usize = 2000;
const MAX_STICKER_SETS: usize = 500;
const MAX_STICKERS_PER_SET: usize = 250;
const MAX_SAVED_GIFS: usize = 500;

#[derive(Clone, Debug, PartialEq, Eq)]
enum PickerDocSource {
    StickerSet { id: i64, access_hash: i64 },
    SavedGifs,
}

#[derive(Clone)]
struct CachedPickerDoc {
    id: i64,
    access_hash: i64,
    file_reference: Vec<u8>,
    thumb: Option<media::ImageSource>,
    source: PickerDocSource,
    last_used: u64,
}

static PICKER_DOC_CACHE: OnceLock<Mutex<HashMap<(String, i64), CachedPickerDoc>>> = OnceLock::new();
static PICKER_DOC_SOURCES: OnceLock<Mutex<HashMap<(String, i64), PickerDocSource>>> = OnceLock::new();
static PICKER_LRU_SEQ: AtomicU64 = AtomicU64::new(1);

fn doc_cache() -> &'static Mutex<HashMap<(String, i64), CachedPickerDoc>> {
    PICKER_DOC_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn doc_sources() -> &'static Mutex<HashMap<(String, i64), PickerDocSource>> {
    PICKER_DOC_SOURCES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_lru_seq() -> u64 {
    PICKER_LRU_SEQ.fetch_add(1, Ordering::Relaxed)
}

pub fn clear_picker_cache() {
    if let Some(cache) = PICKER_DOC_CACHE.get() {
        if let Ok(mut guard) = cache.lock() {
            guard.clear();
            guard.shrink_to_fit();
        }
    }
    if let Some(sources) = PICKER_DOC_SOURCES.get() {
        if let Ok(mut guard) = sources.lock() {
            guard.clear();
            guard.shrink_to_fit();
        }
    }
}

fn cache_picker_doc(slot: &str, doc: &tl::types::Document, source: PickerDocSource) {
    let key = (slot.to_owned(), doc.id);
    if let Ok(mut sources) = doc_sources().lock() {
        if sources.len() >= MAX_PICKER_DOC_SOURCES && !sources.contains_key(&key) {
            let drop_keys: Vec<(String, i64)> =
                sources.keys().take(MAX_PICKER_DOC_SOURCES / 4).cloned().collect();
            for k in drop_keys {
                sources.remove(&k);
            }
        }
        sources.insert(key.clone(), source.clone());
    }
    let entry = CachedPickerDoc {
        id: doc.id,
        access_hash: doc.access_hash,
        file_reference: doc.file_reference.clone(),
        thumb: media::document_thumb(doc),
        source,
        last_used: next_lru_seq(),
    };
    if let Ok(mut guard) = doc_cache().lock() {
        if guard.len() >= MAX_PICKER_DOCS && !guard.contains_key(&key) {
            let mut by_age: Vec<((String, i64), u64)> =
                guard.iter().map(|(k, v)| (k.clone(), v.last_used)).collect();
            by_age.sort_unstable_by_key(|(_, ts)| *ts);
            for (k, _) in by_age.into_iter().take(MAX_PICKER_DOCS / 2) {
                guard.remove(&k);
            }
        }
        guard.insert(key, entry);
    }
}

fn is_file_reference_error(err: &UiError) -> bool {
    matches!(
        err.code.as_str(),
        "FILE_REFERENCE_EXPIRED" | "FILE_REFERENCE_INVALID" | "FILE_REFERENCE_EMPTY"
    ) || (err.code.starts_with("FILE_REFERENCE_") && err.code.ends_with("_EXPIRED"))
}

async fn with_picker_ref_retry<S, T, Op, Ref, OpFut, RefFut>(
    initial: S,
    op: Op,
    refresh: Ref,
) -> Result<T, UiError>
where
    Op: Fn(S) -> OpFut,
    Ref: FnOnce() -> RefFut,
    OpFut: std::future::Future<Output = Result<T, UiError>>,
    RefFut: std::future::Future<Output = Result<Option<S>, UiError>>,
{
    match op(initial).await {
        Ok(value) => Ok(value),
        Err(first) if is_file_reference_error(&first) => match refresh().await? {
            Some(fresh) => op(fresh).await,
            None => Err(first),
        },
        Err(err) => Err(err),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerSetSummary {
    pub id: String,
    pub access_hash: String,
    pub title: String,
    pub short_name: String,
    pub count: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerItem {
    pub doc_id: String,
    pub alt: String,
    pub mime_type: String,
    pub width: i32,
    pub height: i32,
    pub animated: bool,
    pub video: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedGifItem {
    pub doc_id: String,
    pub mime_type: String,
    pub width: i32,
    pub height: i32,
}

fn check_window(window: &tauri::Window) -> Result<(), UiError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(UiError::new("FORBIDDEN", "main window required"))
    }
}

fn extract_doc_dims_and_alt(doc: &tl::types::Document) -> (i32, i32, String) {
    let mut width = 0i32;
    let mut height = 0i32;
    let mut alt = String::new();
    for attr in &doc.attributes {
        match attr {
            tl::enums::DocumentAttribute::ImageSize(sz) => {
                width = sz.w;
                height = sz.h;
            }
            tl::enums::DocumentAttribute::Video(v) => {
                width = v.w;
                height = v.h;
            }
            tl::enums::DocumentAttribute::Sticker(st) => {
                if alt.is_empty() && !st.alt.is_empty() {
                    alt = st.alt.clone();
                }
            }
            _ => {}
        }
    }
    (width, height, alt)
}

fn map_sticker_doc(doc: &tl::types::Document) -> StickerItem {
    let (width, height, alt) = extract_doc_dims_and_alt(doc);
    let animated = doc.mime_type == "application/x-tgsticker";
    let video = doc.mime_type == "video/webm";
    StickerItem {
        doc_id: doc.id.to_string(),
        alt,
        mime_type: doc.mime_type.clone(),
        width: if width > 0 { width } else { 512 },
        height: if height > 0 { height } else { 512 },
        animated,
        video,
    }
}

fn map_gif_doc(doc: &tl::types::Document) -> SavedGifItem {
    let (width, height, _) = extract_doc_dims_and_alt(doc);
    SavedGifItem {
        doc_id: doc.id.to_string(),
        mime_type: doc.mime_type.clone(),
        width: if width > 0 { width } else { 320 },
        height: if height > 0 { height } else { 240 },
    }
}

#[tauri::command]
pub async fn sticker_sets_list(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<Vec<StickerSetSummary>, UiError> {
    check_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let res = handles
        .client
        .invoke(&tl::functions::messages::GetAllStickers { hash: 0 })
        .await?;
    let tl::enums::messages::AllStickers::Stickers(all) = res else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for set in all.sets.into_iter().take(MAX_STICKER_SETS) {
        let tl::enums::StickerSet::Set(s) = set;
        out.push(StickerSetSummary {
            id: s.id.to_string(),
            access_hash: s.access_hash.to_string(),
            title: s.title,
            short_name: s.short_name,
            count: s.count,
        });
    }
    Ok(out)
}

#[tauri::command]
pub async fn sticker_set_items(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    set_id: String,
    access_hash: String,
) -> Result<Vec<StickerItem>, UiError> {
    check_window(&window)?;
    let id: i64 = set_id
        .trim()
        .parse()
        .map_err(|_| UiError::new("INVALID_STICKER_SET", "invalid sticker set id"))?;
    let hash: i64 = access_hash
        .trim()
        .parse()
        .map_err(|_| UiError::new("INVALID_STICKER_SET", "invalid sticker set access hash"))?;
    let handles = tg.handles_for(&slot).await?;
    let res = handles
        .client
        .invoke(&tl::functions::messages::GetStickerSet {
            stickerset: tl::types::InputStickerSetId {
                id,
                access_hash: hash,
            }
            .into(),
            hash: 0,
        })
        .await?;
    let tl::enums::messages::StickerSet::Set(set) = res else {
        return Ok(Vec::new());
    };
    let source = PickerDocSource::StickerSet {
        id,
        access_hash: hash,
    };
    let mut out = Vec::new();
    for doc_enum in set.documents.into_iter().take(MAX_STICKERS_PER_SET) {
        let tl::enums::Document::Document(doc) = doc_enum else {
            continue;
        };
        cache_picker_doc(&handles.slot, &doc, source.clone());
        out.push(map_sticker_doc(&doc));
    }
    Ok(out)
}

#[tauri::command]
pub async fn saved_gifs_list(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<Vec<SavedGifItem>, UiError> {
    check_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let res = handles
        .client
        .invoke(&tl::functions::messages::GetSavedGifs { hash: 0 })
        .await?;
    let tl::enums::messages::SavedGifs::Gifs(gifs) = res else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for doc_enum in gifs.gifs.into_iter().take(MAX_SAVED_GIFS) {
        let tl::enums::Document::Document(doc) = doc_enum else {
            continue;
        };
        cache_picker_doc(&handles.slot, &doc, PickerDocSource::SavedGifs);
        out.push(map_gif_doc(&doc));
    }
    Ok(out)
}

async fn refresh_picker_doc(
    handles: &crate::tg::Handles,
    source: &PickerDocSource,
    target_id: i64,
) -> Result<Option<CachedPickerDoc>, UiError> {
    let mut found = None;
    match source {
        PickerDocSource::StickerSet { id, access_hash } => {
            let res = handles
                .client
                .invoke(&tl::functions::messages::GetStickerSet {
                    stickerset: tl::types::InputStickerSetId {
                        id: *id,
                        access_hash: *access_hash,
                    }
                    .into(),
                    hash: 0,
                })
                .await?;
            if let tl::enums::messages::StickerSet::Set(set) = res {
                for doc_enum in set.documents {
                    let tl::enums::Document::Document(doc) = doc_enum else {
                        continue;
                    };
                    let doc_id = doc.id;
                    cache_picker_doc(&handles.slot, &doc, source.clone());
                    if doc_id == target_id {
                        found = doc_cache()
                            .lock()
                            .ok()
                            .and_then(|g| g.get(&(handles.slot.clone(), doc_id)).cloned());
                    }
                }
            }
        }
        PickerDocSource::SavedGifs => {
            let res = handles
                .client
                .invoke(&tl::functions::messages::GetSavedGifs { hash: 0 })
                .await?;
            if let tl::enums::messages::SavedGifs::Gifs(gifs) = res {
                for doc_enum in gifs.gifs {
                    let tl::enums::Document::Document(doc) = doc_enum else {
                        continue;
                    };
                    let doc_id = doc.id;
                    cache_picker_doc(&handles.slot, &doc, PickerDocSource::SavedGifs);
                    if doc_id == target_id {
                        found = doc_cache()
                            .lock()
                            .ok()
                            .and_then(|g| g.get(&(handles.slot.clone(), doc_id)).cloned());
                    }
                }
            }
        }
    }
    Ok(found)
}

async fn resolve_picker_doc(
    handles: &crate::tg::Handles,
    doc_id: i64,
) -> Result<CachedPickerDoc, UiError> {
    let key = (handles.slot.clone(), doc_id);
    if let Ok(mut guard) = doc_cache().lock() {
        if let Some(entry) = guard.get_mut(&key) {
            entry.last_used = next_lru_seq();
            return Ok(entry.clone());
        }
    }
    let known_source = doc_sources()
        .lock()
        .ok()
        .and_then(|g| g.get(&key).cloned());
    if let Some(source) = known_source {
        if let Some(refreshed) = refresh_picker_doc(handles, &source, doc_id).await? {
            return Ok(refreshed);
        }
    }
    Err(UiError::new("NOT_FOUND", "sticker/gif metadata expired"))
}

#[tauri::command]
pub async fn picker_media_thumb(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    doc_id: String,
) -> Result<Option<String>, UiError> {
    check_window(&window)?;
    let id: i64 = doc_id
        .trim()
        .parse()
        .map_err(|_| UiError::new("INVALID_DOC", "invalid document id"))?;
    let handles = tg.handles_for(&slot).await?;
    let cached = resolve_picker_doc(&handles, id).await?;
    let Some(initial_thumb) = cached.thumb.as_ref() else {
        return Ok(None);
    };
    let dir = tg.cache_dir_for(&handles.slot).join("picker");
    if tokio::fs::symlink_metadata(&dir)
        .await
        .is_ok_and(|m| crate::tg::is_link(&m))
    {
        return Err(UiError::new(
            "MEDIA_PATH_INVALID",
            "refusing to access symlinked picker cache directory",
        ));
    }
    let mut final_path = dir.join(format!("{id}.{}", initial_thumb.ext));
    let cached_valid = tokio::fs::symlink_metadata(&final_path)
        .await
        .is_ok_and(|m| m.is_file() && !crate::tg::is_link(&m) && m.len() > 0);
    if !cached_valid {
        let _ = tokio::fs::create_dir_all(&dir).await;
        let source = cached.source.clone();
        let client = handles.client.clone();
        let dir_ref = &dir;
        let written_path = with_picker_ref_retry(
            cached,
            |doc| {
                let client = client.clone();
                async move {
                    let Some(thumb) = doc.thumb else {
                        return Ok(None);
                    };
                    let target = dir_ref.join(format!("{id}.{}", thumb.ext));
                    media::fetch(&client, &thumb, &target).await?;
                    Ok(Some(target))
                }
            },
            || refresh_picker_doc(&handles, &source, id),
        )
        .await?;
        let Some(p) = written_path else {
            return Ok(None);
        };
        final_path = p;
    }
    Ok(Some(final_path.to_string_lossy().into_owned()))
}

fn confirmed_sent_id(updates: &tl::enums::Updates, random_id: i64, peer_id: i64) -> Option<i32> {
    fn from_list(list: &[tl::enums::Update], random_id: i64, peer_id: i64) -> Option<i32> {
        for upd in list {
            if let tl::enums::Update::MessageId(m) = upd {
                if m.random_id == random_id && m.id > 0 {
                    return Some(m.id);
                }
            }
        }
        let mut fallback: Option<i32> = None;
        for upd in list {
            let msg = match upd {
                tl::enums::Update::NewMessage(m) => Some(&m.message),
                tl::enums::Update::NewChannelMessage(m) => Some(&m.message),
                _ => None,
            };
            if let Some(tl::enums::Message::Message(raw)) = msg {
                if raw.out && raw.id > 0 {
                    let msg_peer = match &raw.peer_id {
                        tl::enums::Peer::User(u) => u.user_id,
                        tl::enums::Peer::Chat(c) => -c.chat_id,
                        tl::enums::Peer::Channel(c) => -1_000_000_000_000 - c.channel_id,
                    };
                    if msg_peer == peer_id {
                        if fallback.is_some() {
                            return None;
                        }
                        fallback = Some(raw.id);
                    }
                }
            }
        }
        fallback
    }

    match updates {
        tl::enums::Updates::UpdateShortSentMessage(s) if s.id > 0 => Some(s.id),
        tl::enums::Updates::Updates(u) => from_list(&u.updates, random_id, peer_id),
        tl::enums::Updates::Combined(u) => from_list(&u.updates, random_id, peer_id),
        _ => None,
    }
}

#[tauri::command]
pub async fn send_saved_document(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    doc_id: String,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<(), UiError> {
    check_window(&window)?;
    let id: i64 = doc_id
        .trim()
        .parse()
        .map_err(|_| UiError::new("INVALID_DOC", "invalid document id"))?;
    let handles = tg.handles_for(&slot).await?;
    let cached = resolve_picker_doc(&handles, id).await?;
    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    let source = cached.source.clone();
    let client = handles.client.clone();
    // Generate random_id ONCE outside retry closure so file_reference retry is idempotent (#018).
    let random_id = generate_random_ids(1)[0];
    let sent_id = with_picker_ref_retry(
        cached,
        |doc| {
            let client = client.clone();
            let peer_ref = &peer;
            async move {
                let request = tl::functions::messages::SendMedia {
                    silent: false,
                    background: false,
                    clear_draft: false,
                    peer: peer_ref.into(),
                    reply_to: crate::forum::topic_reply_to(topic_id, reply_to),
                    media: tl::enums::InputMedia::Document(tl::types::InputMediaDocument {
                        spoiler: false,
                        id: tl::types::InputDocument {
                            id: doc.id,
                            access_hash: doc.access_hash,
                            file_reference: doc.file_reference,
                        }
                        .into(),
                        video_cover: None,
                        video_timestamp: None,
                        ttl_seconds: None,
                        query: None,
                    }),
                    message: String::new(),
                    random_id,
                    reply_markup: None,
                    entities: None,
                    schedule_date: None,
                    schedule_repeat_period: None,
                    send_as: None,
                    noforwards: false,
                    update_stickersets_order: false,
                    invert_media: false,
                    quick_reply_shortcut: None,
                    effect: None,
                    allow_paid_floodskip: false,
                    allow_paid_stars: None,
                    suggested_post: None,
                };
                let updates = client.invoke(&request).await?;
                Ok(confirmed_sent_id(&updates, random_id, peer_id))
            }
        },
        || refresh_picker_doc(&handles, &source, id),
    )
    .await?;
    // #018: Honor "Read after send" consistently with text/file/voice sends.
    crate::chats::maybe_mark_read_after_send(
        &tg,
        &handles,
        peer_id,
        topic_id,
        sent_id,
        reply_to.is_some(),
    )
    .await;
    crate::actions::schedule_send_offline(&tg, &handles);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_doc(id: i64, mime: &str) -> tl::types::Document {
        tl::types::Document {
            id,
            access_hash: 999,
            file_reference: vec![1, 2, 3],
            date: 100,
            mime_type: mime.to_owned(),
            size: 4096,
            thumbs: None,
            video_thumbs: None,
            dc_id: 2,
            attributes: vec![
                tl::enums::DocumentAttribute::ImageSize(tl::types::DocumentAttributeImageSize {
                    w: 512,
                    h: 512,
                }),
                tl::enums::DocumentAttribute::Sticker(tl::types::DocumentAttributeSticker {
                    mask: false,
                    alt: "🔥".to_owned(),
                    stickerset: tl::enums::InputStickerSet::Empty,
                    mask_coords: None,
                }),
            ],
        }
    }

    #[test]
    fn maps_sticker_and_gif_and_clears_cache() {
        let st = map_sticker_doc(&sample_doc(10, "image/webp"));
        assert_eq!(st.doc_id, "10");
        assert_eq!(st.alt, "🔥");
        assert!(!st.animated && !st.video);

        let gif = map_gif_doc(&sample_doc(20, "video/mp4"));
        assert_eq!(gif.doc_id, "20");
        assert_eq!(gif.width, 512);

        cache_picker_doc("slot-test", &sample_doc(30, "image/webp"), PickerDocSource::SavedGifs);
        assert!(doc_cache().lock().unwrap().contains_key(&("slot-test".to_owned(), 30)));
        clear_picker_cache();
        assert!(doc_cache().lock().unwrap().is_empty());
    }

    #[test]
    fn recognizes_file_reference_errors() {
        assert!(is_file_reference_error(&UiError::new("FILE_REFERENCE_EXPIRED", "expired")));
        assert!(is_file_reference_error(&UiError::new("FILE_REFERENCE_INVALID", "invalid")));
        assert!(is_file_reference_error(&UiError::new("FILE_REFERENCE_EMPTY", "empty")));
        assert!(is_file_reference_error(&UiError::new("FILE_REFERENCE_0_EXPIRED", "indexed")));
        assert!(!is_file_reference_error(&UiError::new("NETWORK", "offline")));
    }

    #[tokio::test]
    async fn with_picker_ref_retry_refreshes_once_on_expired_reference() {
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::Arc;

        let attempts = Arc::new(AtomicUsize::new(0));
        let refreshes = Arc::new(AtomicUsize::new(0));
        let out = with_picker_ref_retry(
            vec![1u8],
            |ref_bytes| {
                let attempts = Arc::clone(&attempts);
                async move {
                    attempts.fetch_add(1, AtomicOrdering::SeqCst);
                    if ref_bytes == vec![1u8] {
                        Err(UiError::new("FILE_REFERENCE_EXPIRED", "expired"))
                    } else {
                        Ok(ref_bytes)
                    }
                }
            },
            || {
                let refreshes = Arc::clone(&refreshes);
                async move {
                    refreshes.fetch_add(1, AtomicOrdering::SeqCst);
                    Ok(Some(vec![2u8]))
                }
            },
        )
        .await
        .unwrap();

        assert_eq!(out, vec![2u8]);
        assert_eq!(attempts.load(AtomicOrdering::SeqCst), 2);
        assert_eq!(refreshes.load(AtomicOrdering::SeqCst), 1);

        // Second expiry after refresh must fail without infinite retry.
        let second_attempts = Arc::new(AtomicUsize::new(0));
        let err = with_picker_ref_retry(
            vec![1u8],
            |_| {
                let second_attempts = Arc::clone(&second_attempts);
                async move {
                    second_attempts.fetch_add(1, AtomicOrdering::SeqCst);
                    Err::<(), _>(UiError::new("FILE_REFERENCE_EXPIRED", "still expired"))
                }
            },
            || async { Ok(Some(vec![2u8])) },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "FILE_REFERENCE_EXPIRED");
        assert_eq!(second_attempts.load(AtomicOrdering::SeqCst), 2);

        // Unrelated errors must not trigger a refresh.
        let other_refreshes = Arc::new(AtomicUsize::new(0));
        let other_err = with_picker_ref_retry(
            vec![1u8],
            |_| async { Err::<(), _>(UiError::new("NETWORK", "down")) },
            || {
                let other_refreshes = Arc::clone(&other_refreshes);
                async move {
                    other_refreshes.fetch_add(1, AtomicOrdering::SeqCst);
                    Ok(Some(vec![2u8]))
                }
            },
        )
        .await
        .unwrap_err();
        assert_eq!(other_err.code, "NETWORK");
        assert_eq!(other_refreshes.load(AtomicOrdering::SeqCst), 0);
    }

    #[test]
    fn wave3_confirmed_sent_id_extracts_matching_random_id_and_short_sent() {
        let short = tl::enums::Updates::UpdateShortSentMessage(tl::types::UpdateShortSentMessage {
            out: true,
            id: 42,
            pts: 1,
            pts_count: 1,
            date: 100,
            media: None,
            entities: None,
            ttl_period: None,
        });
        assert_eq!(confirmed_sent_id(&short, 999, 10), Some(42));

        let combined = tl::enums::Updates::Updates(tl::types::Updates {
            updates: vec![
                tl::enums::Update::MessageId(tl::types::UpdateMessageId { id: 11, random_id: 1 }),
                tl::enums::Update::MessageId(tl::types::UpdateMessageId { id: 77, random_id: 555 }),
            ],
            users: vec![],
            chats: vec![],
            date: 100,
            seq: 1,
        });
        assert_eq!(confirmed_sent_id(&combined, 555, 10), Some(77));
        assert_eq!(confirmed_sent_id(&combined, 999, 10), None);
    }
}

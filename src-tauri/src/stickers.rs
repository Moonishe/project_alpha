use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use grammers_client::tl;
use serde::Serialize;
use tauri::State;

use crate::actions::generate_random_ids;
use crate::error::UiError;
use crate::media;
use crate::tg::Telegram;

const MAX_PICKER_DOCS: usize = 600;
const MAX_STICKER_SETS: usize = 60;
const MAX_STICKERS_PER_SET: usize = 120;
const MAX_SAVED_GIFS: usize = 80;

#[derive(Clone)]
struct CachedPickerDoc {
    id: i64,
    access_hash: i64,
    file_reference: Vec<u8>,
    thumb: Option<media::ImageSource>,
}

static PICKER_DOC_CACHE: OnceLock<Mutex<HashMap<(String, i64), CachedPickerDoc>>> = OnceLock::new();

fn doc_cache() -> &'static Mutex<HashMap<(String, i64), CachedPickerDoc>> {
    PICKER_DOC_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_picker_cache() {
    let Some(cache) = PICKER_DOC_CACHE.get() else {
        return;
    };
    if let Ok(mut guard) = cache.lock() {
        guard.clear();
        guard.shrink_to_fit();
    }
}

fn cache_picker_doc(slot: &str, doc: &tl::types::Document) {
    let entry = CachedPickerDoc {
        id: doc.id,
        access_hash: doc.access_hash,
        file_reference: doc.file_reference.clone(),
        thumb: media::document_thumb(doc),
    };
    if let Ok(mut guard) = doc_cache().lock() {
        if guard.len() >= MAX_PICKER_DOCS {
            let keys: Vec<(String, i64)> = guard.keys().take(MAX_PICKER_DOCS / 2).cloned().collect();
            for k in keys {
                guard.remove(&k);
            }
        }
        guard.insert((slot.to_owned(), doc.id), entry);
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
    let mut out = Vec::new();
    for doc_enum in set.documents.into_iter().take(MAX_STICKERS_PER_SET) {
        let tl::enums::Document::Document(doc) = doc_enum else {
            continue;
        };
        cache_picker_doc(&handles.slot, &doc);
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
        cache_picker_doc(&handles.slot, &doc);
        out.push(map_gif_doc(&doc));
    }
    Ok(out)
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
    let cached = doc_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(&(handles.slot.clone(), id)).cloned())
        .ok_or_else(|| UiError::new("NOT_FOUND", "sticker/gif metadata expired"))?;
    let Some(thumb) = cached.thumb else {
        return Ok(None);
    };
    let dir = tg.cache_dir_for(&handles.slot).join("picker");
    let path = dir.join(format!("{id}.{}", thumb.ext));
    if !path.exists() {
        let _ = std::fs::create_dir_all(&dir);
        media::fetch(&handles.client, &thumb, &path).await?;
    }
    Ok(Some(path.to_string_lossy().into_owned()))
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
    let cached = doc_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(&(handles.slot.clone(), id)).cloned())
        .ok_or_else(|| UiError::new("NOT_FOUND", "sticker/gif metadata expired"))?;
    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    let request = tl::functions::messages::SendMedia {
        silent: false,
        background: false,
        clear_draft: false,
        peer: (&peer).into(),
        reply_to: crate::forum::topic_reply_to(topic_id, reply_to),
        media: tl::enums::InputMedia::Document(tl::types::InputMediaDocument {
            spoiler: false,
            id: tl::types::InputDocument {
                id: cached.id,
                access_hash: cached.access_hash,
                file_reference: cached.file_reference,
            }
            .into(),
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
            query: None,
        }),
        message: String::new(),
        random_id: generate_random_ids(1)[0],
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
    handles.client.invoke(&request).await?;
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

        cache_picker_doc("slot-test", &sample_doc(30, "image/webp"));
        assert!(doc_cache().lock().unwrap().contains_key(&("slot-test".to_owned(), 30)));
        clear_picker_cache();
        assert!(doc_cache().lock().unwrap().is_empty());
    }
}

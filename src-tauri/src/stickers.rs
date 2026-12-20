use std::collections::HashMap;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use grammers_client::tl;
use parking_lot::{Mutex, MutexGuard};
use rustc_hash::FxHashMap;
use serde::Serialize;
use tauri::State;

use crate::actions::{generate_random_id, send_media_request};
use crate::error::UiError;
use crate::media::{self, is_file_reference_error};
use crate::tg::Telegram;

const MAX_PICKER_DOCS: usize = 1200;
const MAX_PICKER_DOC_SOURCES: usize = 2000;
const MAX_STICKER_SETS: usize = 500;
const MAX_STICKERS_PER_SET: usize = 250;
const MAX_SAVED_GIFS: usize = 500;
const MAX_CACHED_SET_ITEMS: usize = 32;
const MAX_BATCH_THUMB_IDS: usize = 128;
const PICKER_LIST_TTL: Duration = Duration::from_secs(300);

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
    animation: Option<media::ImageSource>,
    source: PickerDocSource,
    last_used: u64,
}

// A slot can be reused after logout. Neither a file reference nor its source
// may be resolved by a later account generation with the same document ID.
type PickerKey = (String, u64, i64);
type SlotGenKey = (String, u64);

#[derive(Clone)]
struct CachedList<T> {
    items: Vec<T>,
    hash: i64,
    fetched_at: Instant,
    last_used: u64,
}

impl<T> CachedList<T> {
    fn is_fresh(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.fetched_at) < PICKER_LIST_TTL
    }
}

#[derive(Default)]
struct PickerCache {
    docs: FxHashMap<PickerKey, CachedPickerDoc>,
    sources: FxHashMap<PickerKey, (PickerDocSource, u64)>,
    sticker_sets: FxHashMap<SlotGenKey, CachedList<StickerSetSummary>>,
    saved_gifs: FxHashMap<SlotGenKey, CachedList<SavedGifItem>>,
    set_items: FxHashMap<PickerKey, CachedList<StickerItem>>,
}

static PICKER_CACHE: OnceLock<Mutex<PickerCache>> = OnceLock::new();
static PICKER_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);
static PICKER_LRU_SEQ: AtomicU64 = AtomicU64::new(1);
static PICKER_THUMB_FLIGHTS: OnceLock<crate::download::FlightMap<PickerKey, Option<String>>> =
    OnceLock::new();
static PICKER_ANIMATION_FLIGHTS: OnceLock<crate::download::FlightMap<PickerKey, Option<(String, String)>>> = OnceLock::new();

fn picker_cache() -> MutexGuard<'static, PickerCache> {
    PICKER_CACHE.get_or_init(|| Mutex::new(PickerCache::default())).lock()
}

fn next_lru_seq() -> u64 {
    PICKER_LRU_SEQ.fetch_add(1, Ordering::Relaxed)
}

fn trim_oldest<T>(
    map: &mut FxHashMap<PickerKey, T>,
    count: usize,
    age: impl Fn(&T) -> u64,
) {
    let Some(last) = count.min(map.len()).checked_sub(1) else {
        return;
    };
    // Select the eviction boundary without copying account keys or sorting
    // the entire cache under the picker lock. Remove exactly the requested
    // number even if several entries share the boundary timestamp.
    let mut ages: Vec<_> = map.values().map(&age).collect();
    let (older, cutoff, _) = ages.select_nth_unstable(last);
    let mut ties = 1 + older.iter().filter(|&&stamp| stamp == *cutoff).count();
    map.retain(|_, entry| {
        let stamp = age(entry);
        if stamp == *cutoff && ties > 0 {
            ties -= 1;
            return false;
        }
        stamp >= *cutoff
    });
}

impl PickerCache {
    fn insert(&mut self, key: PickerKey, doc: CachedPickerDoc) {
        if self.sources.len() >= MAX_PICKER_DOC_SOURCES && !self.sources.contains_key(&key) {
            trim_oldest(&mut self.sources, MAX_PICKER_DOC_SOURCES / 4, |(_, age)| *age);
        }
        self.sources.insert(key.clone(), (doc.source.clone(), doc.last_used));
        if self.docs.len() >= MAX_PICKER_DOCS && !self.docs.contains_key(&key) {
            trim_oldest(&mut self.docs, MAX_PICKER_DOCS / 2, |entry| entry.last_used);
        }
        self.docs.insert(key, doc);
    }

    fn lookup(&mut self, key: &PickerKey) -> (Option<CachedPickerDoc>, Option<PickerDocSource>) {
        let now = next_lru_seq();
        let source = self.sources.get_mut(key).map(|(source, age)| {
            *age = now;
            source.clone()
        });
        let doc = self.docs.get_mut(key).map(|doc| {
            doc.last_used = now;
            doc.clone()
        });
        (doc, source)
    }

    fn trim(&mut self) {
        // Minimization can leave the picker open. Retain only the bounded
        // origin index so the next click can renew its Telegram reference.
        self.docs.clear();
        self.docs.shrink_to_fit();
        self.set_items.clear();
        self.set_items.shrink_to_fit();
    }

    fn forget(&mut self, slot: &str) {
        self.docs.retain(|(owner, _, _), _| owner != slot);
        self.sources.retain(|(owner, _, _), _| owner != slot);
        self.sticker_sets.retain(|(owner, _), _| owner != slot);
        self.saved_gifs.retain(|(owner, _), _| owner != slot);
        self.set_items.retain(|(owner, _, _), _| owner != slot);
    }

    fn insert_set_items(&mut self, key: PickerKey, items: Vec<StickerItem>, hash: i64, now: Instant) {
        if self.set_items.len() >= MAX_CACHED_SET_ITEMS && !self.set_items.contains_key(&key) {
            trim_oldest(&mut self.set_items, MAX_CACHED_SET_ITEMS / 4, |entry| entry.last_used);
        }
        self.set_items.insert(
            key,
            CachedList { items, hash, fetched_at: now, last_used: next_lru_seq() },
        );
    }
}

pub fn clear_picker_cache() {
    PICKER_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
    picker_cache().trim();
}

pub(crate) fn forget_picker_slot(slot: &str) {
    picker_cache().forget(slot);
}

fn picker_entry(doc: &tl::types::Document, source: PickerDocSource) -> CachedPickerDoc {
    CachedPickerDoc {
        id: doc.id,
        access_hash: doc.access_hash,
        file_reference: doc.file_reference.clone(),
        thumb: media::document_thumb(doc),
        animation: media::picker_animation(doc),
        source,
        last_used: next_lru_seq(),
    }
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
    let key = (handles.slot.clone(), handles.generation);
    let now = Instant::now();
    let cached_hash = {
        let mut cache = picker_cache();
        if let Some(entry) = cache.sticker_sets.get_mut(&key) {
            entry.last_used = next_lru_seq();
            if entry.is_fresh(now) {
                return Ok(entry.items.clone());
            }
            Some(entry.hash)
        } else {
            None
        }
    };
    let hash = cached_hash.unwrap_or(0);
    let res = crate::download::timed("sticker sets", crate::download::METADATA_TIMEOUT, async {
        Ok(handles.client.invoke(&tl::functions::messages::GetAllStickers { hash }).await?)
    }).await?;
    media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
    let fetched_at = Instant::now();
    match res {
        tl::enums::messages::AllStickers::NotModified => {
            let mut cache = picker_cache();
            if let Some(entry) = cache.sticker_sets.get_mut(&key) {
                entry.fetched_at = fetched_at;
                entry.last_used = next_lru_seq();
                return Ok(entry.items.clone());
            }
            Ok(Vec::new())
        }
        tl::enums::messages::AllStickers::Stickers(all) => {
            let new_hash = all.hash;
            let mut out = Vec::with_capacity(all.sets.len().min(MAX_STICKER_SETS));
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
            picker_cache().sticker_sets.insert(
                key,
                CachedList {
                    items: out.clone(),
                    hash: new_hash,
                    fetched_at,
                    last_used: next_lru_seq(),
                },
            );
            Ok(out)
        }
    }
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
    let cache_key = (handles.slot.clone(), handles.generation, id);
    let cache_epoch = PICKER_CACHE_EPOCH.load(Ordering::Acquire);
    let now = Instant::now();
    let cached_hash = {
        let mut cache = picker_cache();
        if let Some(entry) = cache.set_items.get_mut(&cache_key) {
            entry.last_used = next_lru_seq();
            if entry.is_fresh(now) {
                return Ok(entry.items.clone());
            }
            Some(entry.hash)
        } else {
            None
        }
    };
    let source = PickerDocSource::StickerSet { id, access_hash: hash };
    match picker_documents_with_hash(&tg, &handles, &source, cached_hash.unwrap_or(0)).await? {
        PickerDocsResult::NotModified => {
            let mut cache = picker_cache();
            if let Some(entry) = cache.set_items.get_mut(&cache_key) {
                entry.fetched_at = Instant::now();
                entry.last_used = next_lru_seq();
                return Ok(entry.items.clone());
            }
            Ok(Vec::new())
        }
        PickerDocsResult::Fresh { docs, hash: new_hash } => {
            let out: Vec<StickerItem> = docs.iter().map(map_sticker_doc).collect();
            let mut cache = picker_cache();
            if PICKER_CACHE_EPOCH.load(Ordering::Acquire) == cache_epoch {
                cache.insert_set_items(cache_key, out.clone(), new_hash, Instant::now());
            }
            Ok(out)
        }
    }
}

#[tauri::command]
pub async fn saved_gifs_list(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<Vec<SavedGifItem>, UiError> {
    check_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let cache_key = (handles.slot.clone(), handles.generation);
    let now = Instant::now();
    let cached_hash = {
        let mut cache = picker_cache();
        if let Some(entry) = cache.saved_gifs.get_mut(&cache_key) {
            entry.last_used = next_lru_seq();
            if entry.is_fresh(now) {
                return Ok(entry.items.clone());
            }
            Some(entry.hash)
        } else {
            None
        }
    };
    match picker_documents_with_hash(&tg, &handles, &PickerDocSource::SavedGifs, cached_hash.unwrap_or(0)).await? {
        PickerDocsResult::NotModified => {
            let mut cache = picker_cache();
            if let Some(entry) = cache.saved_gifs.get_mut(&cache_key) {
                entry.fetched_at = Instant::now();
                entry.last_used = next_lru_seq();
                return Ok(entry.items.clone());
            }
            Ok(Vec::new())
        }
        PickerDocsResult::Fresh { docs, hash: new_hash } => {
            let out: Vec<SavedGifItem> = docs.iter().map(map_gif_doc).collect();
            picker_cache().saved_gifs.insert(
                cache_key,
                CachedList {
                    items: out.clone(),
                    hash: new_hash,
                    fetched_at: Instant::now(),
                    last_used: next_lru_seq(),
                },
            );
            Ok(out)
        }
    }
}

enum PickerDocsResult {
    NotModified,
    Fresh { docs: Vec<tl::types::Document>, hash: i64 },
}

/// Fetch the originating set on first open and when a document reference
/// expires. Bound both paths by the same metadata timeout and reject replies
/// from an account that has since been removed or hidden.
async fn picker_documents(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    source: &PickerDocSource,
) -> Result<Vec<tl::types::Document>, UiError> {
    match picker_documents_with_hash(tg, handles, source, 0).await? {
        PickerDocsResult::NotModified => Ok(Vec::new()),
        PickerDocsResult::Fresh { docs, .. } => Ok(docs),
    }
}

async fn picker_documents_with_hash(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    source: &PickerDocSource,
    hash: i64,
) -> Result<PickerDocsResult, UiError> {
    let cache_epoch = PICKER_CACHE_EPOCH.load(Ordering::Acquire);
    let fetched = crate::download::timed("picker documents", crate::download::METADATA_TIMEOUT, async {
        match source {
            PickerDocSource::StickerSet { id, access_hash } => {
                let response = handles.client.invoke(&tl::functions::messages::GetStickerSet {
                    stickerset: tl::types::InputStickerSetId { id: *id, access_hash: *access_hash }.into(),
                    hash: i32::try_from(hash).unwrap_or(0),
                }).await?;
                match response {
                    tl::enums::messages::StickerSet::NotModified => Ok(None),
                    tl::enums::messages::StickerSet::Set(set) => {
                        let tl::enums::StickerSet::Set(meta) = set.set;
                        Ok(Some((set.documents, i64::from(meta.hash))))
                    }
                }
            }
            PickerDocSource::SavedGifs => {
                let response = handles.client.invoke(&tl::functions::messages::GetSavedGifs { hash }).await?;
                match response {
                    tl::enums::messages::SavedGifs::NotModified => Ok(None),
                    tl::enums::messages::SavedGifs::Gifs(gifs) => Ok(Some((gifs.gifs, gifs.hash))),
                }
            }
        }
    }).await?;
    let Some((docs, new_hash)) = fetched else {
        media::ensure_account_current(tg, &handles.slot, handles.generation)?;
        return Ok(PickerDocsResult::NotModified);
    };
    let limit = match source {
        PickerDocSource::StickerSet { .. } => MAX_STICKERS_PER_SET,
        PickerDocSource::SavedGifs => MAX_SAVED_GIFS,
    };
    let _guard = tg.lock_slot_db(&handles.slot).await;
    media::ensure_account_current(tg, &handles.slot, handles.generation)?;
    let mut out = Vec::with_capacity(docs.len().min(limit));
    for item in docs.into_iter().take(limit) {
        if let tl::enums::Document::Document(doc) = item {
            out.push(doc);
        }
    }
    if PICKER_CACHE_EPOCH.load(Ordering::Acquire) == cache_epoch {
        let mut cache = picker_cache();
        if PICKER_CACHE_EPOCH.load(Ordering::Acquire) == cache_epoch {
            for doc in &out {
                let key = (handles.slot.clone(), handles.generation, doc.id);
                cache.insert(key, picker_entry(doc, source.clone()));
            }
        }
    }
    Ok(PickerDocsResult::Fresh { docs: out, hash: new_hash })
}

async fn refresh_picker_doc(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    source: &PickerDocSource,
    target_id: i64,
) -> Result<Option<CachedPickerDoc>, UiError> {
    let docs = picker_documents(tg, handles, source).await?;
    Ok(docs.iter().find(|doc| doc.id == target_id)
        .map(|doc| picker_entry(doc, source.clone())))
}

async fn resolve_picker_doc(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    doc_id: i64,
) -> Result<CachedPickerDoc, UiError> {
    let key = (handles.slot.clone(), handles.generation, doc_id);
    let (cached, known_source) = picker_cache().lookup(&key);
    if let Some(entry) = cached {
        return Ok(entry);
    }
    if let Some(source) = known_source {
        if let Some(refreshed) = refresh_picker_doc(tg, handles, &source, doc_id).await? {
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
    let cached = resolve_picker_doc(&tg, &handles, id).await?;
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
    let final_path = dir.join(format!("{id}.{}", initial_thumb.ext));
    let cached_valid = media::cached_image_matches(&final_path, initial_thumb).await;
    if !cached_valid {
        let flight_key: PickerKey = (handles.slot.clone(), handles.generation, id);
        let source_ref = &cached.source;
        let tg_ref = tg.inner();
        let handles_ref = &handles;
        let dir_ref = &dir;
        let written_path = PICKER_THUMB_FLIGHTS
            .get_or_init(crate::download::FlightMap::new)
            .run(flight_key, || async {
                with_picker_ref_retry(
                    cached.clone(),
                    |doc| async move {
                        let Some(thumb) = doc.thumb else {
                            return Ok(None);
                        };
                        let target = dir_ref.join(format!("{id}.{}", thumb.ext));
                        media::fetch_for_account(tg_ref, handles_ref, &thumb, &target).await?;
                        Ok(Some(target.to_string_lossy().into_owned()))
                    },
                    || refresh_picker_doc(tg_ref, handles_ref, source_ref, id),
                )
                .await
            })
            .await?;
        let Some(p) = written_path else {
            return Ok(None);
        };
        media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
        return Ok(Some(p));
    }
    media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
    Ok(Some(final_path.to_string_lossy().into_owned()))
}

/// Full animation is requested only while the frontend owns a visible pool lease.
#[tauri::command]
pub async fn picker_media_animation(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    doc_id: String,
) -> Result<Option<(String, String)>, UiError> {
    check_window(&window)?;
    let id: i64 = doc_id.trim().parse()
        .map_err(|_| UiError::new("INVALID_DOC", "invalid document id"))?;
    let handles = tg.handles_for(&slot).await?;
    let cached = resolve_picker_doc(&tg, &handles, id).await?;
    let Some(animation) = cached.animation.as_ref() else { return Ok(None); };
    // Prefix, rather than a nested tree, keeps existing bounded cache sweeps effective.
    let dir = tg.cache_dir_for(&handles.slot).join("picker");
    if tokio::fs::symlink_metadata(&dir).await.is_ok_and(|m| crate::tg::is_link(&m)) {
        return Err(UiError::new("MEDIA_PATH_INVALID", "symlinked picker cache directory"));
    }
    let path = dir.join(format!("animation-{id}.{}", animation.ext));
    if media::cached_image_matches(&path, animation).await {
        media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
        return Ok(Some((path.to_string_lossy().into_owned(), animation.ext.to_owned())));
    }
    let tg_ref = tg.inner();
    let handles_ref = &handles;
    let source_ref = &cached.source;
    let dir_ref = &dir;
    let result = PICKER_ANIMATION_FLIGHTS.get_or_init(crate::download::FlightMap::new)
        .run((handles.slot.clone(), handles.generation, id), || async {
            with_picker_ref_retry(cached.clone(), |doc| async move {
                let Some(animation) = doc.animation else { return Ok(None); };
                let path = dir_ref.join(format!("animation-{id}.{}", animation.ext));
                media::fetch_for_account(tg_ref, handles_ref, &animation, &path).await?;
                Ok(Some((path.to_string_lossy().into_owned(), animation.ext.to_owned())))
            }, || refresh_picker_doc(tg_ref, handles_ref, source_ref, id)).await
        }).await?;
    media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
    Ok(result)
}

fn scan_cached_picker_thumbs(
    dir: &std::path::Path,
    candidates: Vec<(String, i64, Option<(&'static str, Option<usize>)>)>,
) -> Result<HashMap<String, String>, UiError> {
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        if crate::tg::is_link(&meta) {
            return Err(UiError::new(
                "MEDIA_PATH_INVALID",
                "refusing to access symlinked picker cache directory",
            ));
        }
    } else {
        return Ok(HashMap::new());
    }
    let mut hits = HashMap::with_capacity(candidates.len());
    for (doc_id, id, known) in candidates {
        let matched = if let Some((ext, expected_size)) = known {
            let path = dir.join(format!("{id}.{ext}"));
            match std::fs::symlink_metadata(&path) {
                Ok(meta)
                    if !crate::tg::is_link(&meta)
                        && meta.is_file()
                        && meta.len() > 0
                        && expected_size.is_none_or(|exp| meta.len() == exp as u64) =>
                {
                    Some(path)
                }
                _ => None,
            }
        } else {
            ["webp", "jpg", "png"].into_iter().find_map(|ext| {
                let path = dir.join(format!("{id}.{ext}"));
                match std::fs::symlink_metadata(&path) {
                    Ok(meta) if !crate::tg::is_link(&meta) && meta.is_file() && meta.len() > 0 => {
                        Some(path)
                    }
                    _ => None,
                }
            })
        };
        if let Some(path) = matched {
            hits.insert(doc_id, path.to_string_lossy().into_owned());
        }
    }
    Ok(hits)
}

/// Batch disk-only lookup for already-downloaded sticker/GIF thumbnails.
/// Avoids N individual IPC round-trips when opening a cached sticker pack or GIF tab.
#[tauri::command]
pub async fn picker_media_thumbs_cached(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    doc_ids: Vec<String>,
) -> Result<HashMap<String, String>, UiError> {
    check_window(&window)?;
    if doc_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let handles = tg.handles_for(&slot).await?;
    let dir = tg.cache_dir_for(&handles.slot).join("picker");
    let candidates: Vec<(String, i64, Option<(&'static str, Option<usize>)>)> = {
        let cache = picker_cache();
        doc_ids
            .into_iter()
            .take(MAX_BATCH_THUMB_IDS)
            .filter_map(|raw| {
                let id: i64 = raw.trim().parse().ok()?;
                let key = (handles.slot.clone(), handles.generation, id);
                let known = cache
                    .docs
                    .get(&key)
                    .and_then(|d| d.thumb.as_ref())
                    .map(|t| (t.ext, t.expected_size));
                Some((raw, id, known))
            })
            .collect()
    };
    let hits = tokio::task::spawn_blocking(move || scan_cached_picker_thumbs(&dir, candidates))
        .await
        .map_err(|_| UiError::new("INTERNAL", "picker cache scan panicked"))??;
    media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
    Ok(hits)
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
    let cached = resolve_picker_doc(&tg, &handles, id).await?;
    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    let source = cached.source.clone();
    let tg_ref = tg.inner();
    let handles_ref = &handles;
    // Generate random_id ONCE outside retry closure so file_reference retry is idempotent (#018).
    let random_id = generate_random_id();
    let sent_id = with_picker_ref_retry(
        cached,
        |doc| {
            let peer_ref = &peer;
            async move {
                tg_ref.ensure_send_current(handles_ref)?;
                media::ensure_account_current(tg_ref, &handles_ref.slot, handles_ref.generation)?;
                let media = tl::enums::InputMedia::Document(tl::types::InputMediaDocument {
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
                });
                let request = send_media_request(peer_ref, media, random_id, topic_id, reply_to);
                let updates = handles_ref.client.invoke(&request).await?;
                Ok(confirmed_sent_id(&updates, random_id, peer_id))
            }
        },
        || refresh_picker_doc(&tg, &handles, &source, id),
    )
    .await?;
    // The RPC already succeeded. Skip obsolete local follow-up actions
    // without making the UI offer a duplicate send.
    if media::ensure_account_current(&tg, &handles.slot, handles.generation).is_err() {
        return Ok(());
    }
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
    fn panel_animation_sources_are_bounded_and_do_not_accept_static_documents() {
        let mut doc = sample_doc(10, "application/x-tgsticker");
        doc.size = 512 * 1024;
        assert_eq!(media::picker_animation(&doc).unwrap().ext, "tgs");
        doc.size += 1;
        assert!(media::picker_animation(&doc).is_none());
        doc.mime_type = "video/mp4".into();
        doc.size = 8 * 1024 * 1024;
        assert_eq!(media::picker_animation(&doc).unwrap().ext, "mp4");
        doc.size += 1;
        assert!(media::picker_animation(&doc).is_none());
        doc.size = 10;
        doc.attributes = vec![tl::types::DocumentAttributeImageSize { w: 2048, h: 512 }.into()];
        assert!(media::picker_animation(&doc).is_none());
        doc.mime_type = "image/webp".into();
        assert!(media::picker_animation(&doc).is_none());
        doc.id = 0;
        doc.mime_type = "video/webm".into();
        assert!(media::picker_animation(&doc).is_none());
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

        let mut cache = PickerCache::default();
        let key = ("222".to_owned(), 7, 30);
        let other = ("333".to_owned(), 7, 30);
        for k in [&key, &other] {
            cache.insert(k.clone(), CachedPickerDoc {
                id: 30,
                access_hash: 1,
                file_reference: vec![1, 2],
                thumb: None,
                animation: None,
                source: PickerDocSource::SavedGifs,
                last_used: next_lru_seq(),
            });
        }
        assert_eq!(cache.lookup(&key).0.unwrap().id, 30);
        let newer = ("222".to_owned(), 8, 30);
        assert!(matches!(cache.lookup(&newer), (None, None)));
        cache.trim();
        assert!(matches!(cache.lookup(&key), (None, Some(PickerDocSource::SavedGifs))));
        cache.forget("222");
        assert!(matches!(cache.lookup(&key), (None, None)));
        assert_eq!(cache.lookup(&other).1, Some(PickerDocSource::SavedGifs));
    }

    #[test]
    fn trim_removes_only_the_oldest_requested_entries_even_with_ties() {
        let mut cache: FxHashMap<PickerKey, u64> = [4, 2, 2, 1, 3, 2]
            .into_iter()
            .enumerate()
            .map(|(id, stamp)| (("111".to_owned(), 1, id as i64), stamp))
            .collect();
        trim_oldest(&mut cache, 0, |&stamp| stamp);
        assert_eq!(cache.len(), 6);
        trim_oldest(&mut cache, 3, |&stamp| stamp);
        let mut kept: Vec<_> = cache.values().copied().collect();
        kept.sort_unstable();
        assert_eq!(kept, [2, 3, 4]);
        trim_oldest(&mut cache, usize::MAX, |&stamp| stamp);
        assert!(cache.is_empty());
        trim_oldest(&mut cache, 1, |&stamp| stamp);
    }

    #[test]
    fn picker_pressure_preserves_recent_origins_and_evicts_cold_entries() {
        let mut cache = PickerCache::default();
        let key = |id| ("111".to_owned(), 3, id);
        for id in 0..=MAX_PICKER_DOC_SOURCES as i64 {
            if id > 0 && id % 100 == 0 {
                assert!(cache.lookup(&key(0)).0.is_some());
            }
            let doc = sample_doc(id, "image/webp");
            cache.insert(key(id), picker_entry(&doc, PickerDocSource::SavedGifs));
            assert!(cache.docs.len() <= MAX_PICKER_DOCS);
            assert!(cache.sources.len() <= MAX_PICKER_DOC_SOURCES);
        }
        assert!(matches!(cache.lookup(&key(1)), (None, None)));
        assert!(cache.lookup(&key(0)).0.is_some());
        cache.trim();
        assert!(matches!(cache.lookup(&key(0)), (None, Some(PickerDocSource::SavedGifs))));
        cache.forget("111");
        assert!(cache.docs.is_empty() && cache.sources.is_empty());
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

    #[test]
    fn picker_list_cache_and_batch_disk_scan_respect_slot_isolation() {
        let mut cache = PickerCache::default();
        let now = Instant::now();
        cache.sticker_sets.insert(
            ("111".to_owned(), 1),
            CachedList {
                items: vec![StickerSetSummary {
                    id: "7".to_owned(),
                    access_hash: "8".to_owned(),
                    title: "Cats".to_owned(),
                    short_name: "cats".to_owned(),
                    count: 10,
                }],
                hash: 4242,
                fetched_at: now,
                last_used: next_lru_seq(),
            },
        );
        cache.insert_set_items(("111".to_owned(), 1, 7), Vec::new(), 99, now);
        cache.insert_set_items(("222".to_owned(), 1, 7), Vec::new(), 100, now);
        assert!(cache.sticker_sets.get(&("111".to_owned(), 1)).unwrap().is_fresh(now));
        cache.forget("111");
        assert!(!cache.sticker_sets.contains_key(&("111".to_owned(), 1)));
        assert!(!cache.set_items.contains_key(&("111".to_owned(), 1, 7)));
        assert!(cache.set_items.contains_key(&("222".to_owned(), 1, 7)));

        let tmp = std::env::temp_dir().join(format!(
            "project_alpha_picker_batch_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("101.webp"), b"RIFF1234").unwrap();
        std::fs::write(tmp.join("102.jpg"), b"JPEG").unwrap();
        let hits = scan_cached_picker_thumbs(
            &tmp,
            vec![
                ("101".to_owned(), 101, Some(("webp", Some(8)))),
                ("102".to_owned(), 102, None),
                ("103".to_owned(), 103, Some(("webp", Some(8)))),
            ],
        )
        .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.contains_key("101"));
        assert!(hits.contains_key("102"));
        assert!(!hits.contains_key("103"));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

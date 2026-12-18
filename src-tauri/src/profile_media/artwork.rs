//! Scoped media references. A compact page hint outlives each heavy TL reference,
//! so returning to the top of a long gallery can still use its on-disk artwork.
use super::*;
use rustc_hash::FxHashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_HINTS: usize = 4096;

/// Prefer a full-quality remote frame. Some music and gift documents only
/// carry bytes inside their PhotoSize. For stickers keep the actual image type.
pub(super) fn thumbnail(doc: &tl::types::Document) -> Option<media::ImageSource> {
    use tl::enums::PhotoSize as Size;
    let animated = matches!(
        doc.mime_type.as_str(),
        "application/x-tgsticker" | "video/webm"
    );
    if let Some(mut src) = media::document_thumb(doc) {
        if animated {
            src.ext = "webp";
        }
        return Some(src);
    }
    let sizes = doc.thumbs.as_deref()?;
    let cached = sizes
        .iter()
        .filter_map(|size| {
            let Size::PhotoCachedSize(s) = size else {
                return None;
            };
            if !(1..=2048).contains(&s.w) || !(1..=2048).contains(&s.h) || s.bytes.len() > 65536 {
                return None;
            }
            let data = s.bytes.as_slice();
            let ext = if data.starts_with(b"\xff\xd8\xff") {
                "jpg"
            } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
                "webp"
            } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
                "png"
            } else {
                return None;
            };
            Some((s, ext))
        })
        .max_by_key(|(s, _)| s.w * s.h);
    if let Some((s, ext)) = cached {
        return Some(media::ImageSource::inline_preview(
            s.bytes.clone(),
            s.w,
            s.h,
            ext,
        ));
    }
    // A stripped JPEG has no alpha. Render an animated sticker from the
    // original TGS/WebM to preserve its transparent background instead.
    if animated {
        return None;
    }
    let packed = sizes.iter().find_map(|size| match size {
        Size::PhotoStrippedSize(s)
            if (4..=4096).contains(&s.bytes.len())
                && s.bytes[0] == 1
                && s.bytes[1] > 0
                && s.bytes[2] > 0 =>
        {
            Some(s)
        }
        _ => None,
    })?;
    let source = tl::types::Document {
        id: doc.id,
        access_hash: doc.access_hash,
        file_reference: Vec::new(),
        date: doc.date,
        mime_type: doc.mime_type.clone(),
        size: doc.size,
        thumbs: Some(vec![packed.clone().into()]),
        video_thumbs: None,
        dc_id: doc.dc_id,
        attributes: Vec::new(),
    };
    let wrapped =
        grammers_client::media::Document::from_raw_media(tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: false,
            round: false,
            voice: false,
            document: Some(source.into()),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        });
    let data = wrapped
        .thumbs()
        .first()?
        .to_data()
        .filter(|b| !b.is_empty())?;
    Some(media::ImageSource::inline_preview(
        data,
        i32::from(packed.bytes[2]),
        i32::from(packed.bytes[1]),
        "jpg",
    ))
}

/// Telegram can reuse one document for the model and several collection icons.
/// Keep independent refresh routes in memory, but share the same cached bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct ArtworkKey {
    id: i64,
    collection: Option<i32>,
}

impl From<i64> for ArtworkKey {
    fn from(id: i64) -> Self {
        Self {
            id,
            collection: None,
        }
    }
}

impl ArtworkKey {
    fn icon(id: i64, collection: i32) -> Self {
        Self {
            id,
            collection: Some(collection),
        }
    }

    fn encode(self) -> String {
        match self.collection {
            Some(c) => format!("c{c}:{}", self.id),
            None => self.id.to_string(),
        }
    }

    pub(super) fn parse(value: &str) -> Result<Self, UiError> {
        let Some(icon) = value.strip_prefix('c') else {
            return value
                .parse::<i64>()
                .map(Self::from)
                .map_err(|_| invalid_page());
        };
        let (collection, id) = icon.split_once(':').ok_or_else(invalid_page)?;
        let collection = collection.parse::<i32>().map_err(|_| invalid_page())?;
        let id = id.parse::<i64>().map_err(|_| invalid_page())?;
        let key = Self::icon(id, collection);
        if collection <= 0 || id == 0 || key.encode() != value {
            return Err(invalid_page());
        }
        Ok(key)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Origin {
    Music(i32),
    Gift(Arc<GiftQuery>),
    Collection(i32),
}

#[derive(Clone)]
pub(super) struct Asset {
    pub(super) image: Option<media::ImageSource>,
    pub(super) animation: Option<media::ImageSource>,
    pub(super) audio: Option<stream::Audio>,
}

impl Asset {
    fn source(&self, animated: bool) -> Option<&media::ImageSource> {
        if animated {
            self.animation.as_ref()
        } else {
            self.image.as_ref()
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileInfo {
    width: i32,
    height: i32,
    ext: &'static str,
    length: Option<usize>,
}

impl FileInfo {
    fn new(src: &media::ImageSource) -> Self {
        Self {
            width: src.width,
            height: src.height,
            ext: src.ext,
            length: src.size(),
        }
    }
    fn path(self, dir: &Path, id: i64) -> PathBuf {
        dir.join(format!("{id}_{}x{}.{}", self.width, self.height, self.ext))
    }
    async fn cached(self, path: &Path) -> bool {
        tokio::fs::symlink_metadata(path).await.is_ok_and(|m| {
            m.is_file()
                && !crate::tg::is_link(&m)
                && m.len() > 0
                && self.length.is_none_or(|n| n as u64 == m.len())
        })
    }
}

#[derive(Clone)]
struct Hint {
    origin: Origin,
    still: Option<FileInfo>,
    motion: Option<FileInfo>,
}

impl Hint {
    fn file(&self, animated: bool) -> Option<FileInfo> {
        if animated { self.motion } else { self.still }
    }
}

#[derive(Default)]
pub(super) struct References {
    seq: u64,
    latest_gen: FxHashMap<String, u64>,
    live: FxHashMap<(Scope, ArtworkKey), (u64, Asset)>,
    hints: FxHashMap<(Scope, ArtworkKey), (u64, Hint)>,
}

impl References {
    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.live.len()
    }

    /// Retire every reference from a slot generation before the account is
    /// disconnected. Keep the generation floor so a delayed response from
    /// the retired login cannot repopulate the cache after the purge.
    pub(super) fn forget_slot(&mut self, slot: &str, generation: u64) {
        self.latest_gen.insert(slot.to_owned(), generation);
        self.live
            .retain(|(scope, _), _| scope.slot != slot || scope.generation >= generation);
        self.hints
            .retain(|(scope, _), _| scope.slot != slot || scope.generation >= generation);
    }

    fn insert<T>(
        seq: &mut u64,
        list: &mut FxHashMap<(Scope, ArtworkKey), (u64, T)>,
        scope: &Scope,
        id: ArtworkKey,
        value: T,
        limit: usize,
    ) {
        let key = (scope.clone(), id);
        if !list.contains_key(&key) && list.len() >= limit {
            if let Some(oldest) = list
                .iter()
                .min_by_key(|(_, (stamp, _))| *stamp)
                .map(|(k, _)| k.clone())
            {
                list.remove(&oldest);
            }
        }
        *seq = seq.wrapping_add(1);
        list.insert(key, (*seq, value));
    }

    fn touch<T: Clone>(
        seq: &mut u64,
        list: &mut FxHashMap<(Scope, ArtworkKey), (u64, T)>,
        scope: &Scope,
        id: ArtworkKey,
    ) -> Option<T> {
        let key = (scope.clone(), id);
        let (stamp, value) = list.get_mut(&key)?;
        *seq = seq.wrapping_add(1);
        *stamp = *seq;
        Some(value.clone())
    }
}

impl ProfileMedia {
    pub(super) fn register(&self, scope: &Scope, id: ArtworkKey, origin: Origin, asset: Asset) {
        let mut entries = self.entries.lock();
        // A delayed page from a retired login must never evict the new login.
        if entries
            .latest_gen
            .get(&scope.slot)
            .is_some_and(|&g| g > scope.generation)
        {
            return;
        }
        let is_newer_gen = entries
            .latest_gen
            .get(&scope.slot)
            .is_none_or(|&g| g < scope.generation);
        if is_newer_gen {
            entries.latest_gen.insert(scope.slot.clone(), scope.generation);
            entries
                .hints
                .retain(|(s, _), _| !(s.slot == scope.slot && s.generation < scope.generation));
            entries
                .live
                .retain(|(s, _), _| !(s.slot == scope.slot && s.generation < scope.generation));
        }
        let hint = Hint {
            origin,
            still: asset.image.as_ref().map(FileInfo::new),
            motion: asset.animation.as_ref().map(FileInfo::new),
        };
        let mut seq = entries.seq;
        References::insert(&mut seq, &mut entries.hints, scope, id, hint, MAX_HINTS);
        References::insert(&mut seq, &mut entries.live, scope, id, asset, MAX_REFERENCES);
        entries.seq = seq;
    }

    fn hint(&self, scope: &Scope, id: impl Into<ArtworkKey>) -> Option<Hint> {
        let mut entries = self.entries.lock();
        let mut seq = entries.seq;
        let out = References::touch(&mut seq, &mut entries.hints, scope, id.into());
        entries.seq = seq;
        out
    }

    pub(super) fn get(&self, scope: &Scope, id: impl Into<ArtworkKey>) -> Option<Asset> {
        let mut entries = self.entries.lock();
        let mut seq = entries.seq;
        let out = References::touch(&mut seq, &mut entries.live, scope, id.into());
        entries.seq = seq;
        out
    }

    pub(super) fn artwork(
        &self,
        scope: &Scope,
        document: &tl::enums::Document,
        query: &Arc<GiftQuery>,
    ) -> (Option<String>, Option<String>) {
        self.sticker(scope, document, Origin::Gift(query.clone()))
    }

    pub(super) fn sticker(
        &self,
        scope: &Scope,
        document: &tl::enums::Document,
        origin: Origin,
    ) -> (Option<String>, Option<String>) {
        let tl::enums::Document::Document(doc) = document else {
            return (None, None);
        };
        let image = thumbnail(doc);
        let animation = media::gift_animation(doc);
        if image.is_none() && animation.is_none() {
            return (None, None);
        }
        let kind = animation.as_ref().map(|src| src.ext.to_string());
        let key = match &origin {
            Origin::Collection(c) => ArtworkKey::icon(doc.id, *c),
            _ => doc.id.into(),
        };
        self.register(
            scope,
            key,
            origin,
            Asset {
                image,
                animation,
                audio: None,
            },
        );
        (Some(key.encode()), kind)
    }
}

// A page may have changed since the click. Only return the exact requested
// document and only if the fresh response still includes it as a public item.
fn restore_gift(
    registry: &ProfileMedia,
    scope: &Scope,
    id: i64,
    query: Arc<GiftQuery>,
    page: tl::types::payments::SavedStarGifts,
) -> Option<Asset> {
    let visible = gift_page(registry, scope, query, &page);
    let key = id.to_string();
    visible
        .gifts
        .iter()
        .any(|g| g.artwork.as_ref() == Some(&key) || g.pattern.as_ref() == Some(&key))
        .then(|| registry.get(scope, id))
        .flatten()
}

// Recheck the exact collection as well as the document. A different tab
// may still reference an icon that was removed from the requested tab.
fn restore_icon(
    registry: &ProfileMedia,
    scope: &Scope,
    id: i64,
    collection: i32,
    response: tl::enums::payments::StarGiftCollections,
) -> Result<Option<Asset>, UiError> {
    let icons = gift_collections(registry, scope, response)?;
    let key = ArtworkKey::icon(id, collection);
    let encoded = key.encode();
    Ok(icons
        .iter()
        .any(|c| c.id == collection && c.icon.as_ref() == Some(&encoded))
        .then(|| registry.get(scope, key))
        .flatten())
}

fn restore_music(
    registry: &ProfileMedia,
    scope: &Scope,
    id: i64,
    position: i32,
    doc: &tl::enums::Document,
) -> Option<Asset> {
    if !matches!(doc, tl::enums::Document::Document(d) if d.id == id) {
        return None;
    }
    registry.track(scope, doc, position)?;
    registry.get(scope, id)
}

struct Request<'a> {
    tg: &'a Telegram,
    registry: &'a ProfileMedia,
    handles: &'a Handles,
    peer: &'a PeerRef,
    scope: &'a Scope,
    id: i64,
    animated: bool,
}

impl Request<'_> {
    async fn refresh(&self, origin: Origin) -> Result<Option<media::ImageSource>, UiError> {
        let Self {
            tg,
            registry,
            handles,
            peer,
            scope,
            id,
            animated,
        } = *self;
        active(tg, handles).await?;
        let asset = match origin {
            Origin::Gift(query) => {
                let page = fetch_gifts(handles, peer, &query).await?;
                active(tg, handles).await?;
                restore_gift(registry, scope, id, query, page)
            }
            Origin::Collection(collection) => {
                let response = fetch_collections(handles, peer).await?;
                active(tg, handles).await?;
                restore_icon(registry, scope, id, collection, response)?
            }
            Origin::Music(position) => {
                let document = if let Some(audio) = registry.get(scope, id).and_then(|a| a.audio) {
                    stream::refresh(handles, peer, &audio)
                        .await?
                        .map(|(doc, _)| doc)
                } else {
                    match fetch_music(handles, peer, position, 1).await? {
                        tl::enums::users::SavedMusic::Music(page) => {
                            page.documents.into_iter().next()
                        }
                        _ => None,
                    }
                };
                active(tg, handles).await?;
                document.and_then(|doc| restore_music(registry, scope, id, position, &doc))
            }
        };
        Ok(asset.and_then(|a| a.source(animated).cloned()))
    }

    async fn fetch(&self, dir: &Path, source: media::ImageSource) -> Result<PathBuf, UiError> {
        let file = FileInfo::new(&source);
        let path = file.path(dir, self.id);
        active(self.tg, self.handles).await?;
        media::fetch_for_account(self.tg, self.handles, &source, &path).await?;
        Ok(path)
    }
}

type ArtworkFlightKey = (Scope, ArtworkKey, bool);
type ArtworkFlightMap = crate::download::FlightMap<ArtworkFlightKey, Option<String>>;
static ARTWORK_FLIGHTS: OnceLock<Mutex<FxHashMap<String, Arc<ArtworkFlightMap>>>> = OnceLock::new();

fn flights_for_slot(slot: &str) -> Arc<ArtworkFlightMap> {
    let mut flights = ARTWORK_FLIGHTS.get_or_init(Default::default).lock();
    Arc::clone(
        flights
            .entry(slot.to_owned())
            .or_insert_with(|| Arc::new(ArtworkFlightMap::new())),
    )
}

pub(super) fn forget_slot(slot: &str) {
    if let Some(flights) = ARTWORK_FLIGHTS.get() {
        flights.lock().remove(slot);
    }
}

pub(super) async fn load(
    tg: &Telegram,
    registry: &ProfileMedia,
    handles: &Handles,
    peer: &PeerRef,
    scope: &Scope,
    key: ArtworkKey,
    animated: bool,
) -> Result<Option<String>, UiError> {
    let id = key.id;
    let Some(hint) = registry.hint(scope, key) else {
        return Ok(None);
    };
    let Some(file) = hint.file(animated) else {
        return Ok(None);
    };
    let root = tg.cache_dir_for(&scope.slot);
    let dir = root.join("profile");
    for folder in [&root, &dir] {
        if tokio::fs::symlink_metadata(folder)
            .await
            .is_ok_and(|meta| crate::tg::is_link(&meta))
        {
            return Err(invalid_page());
        }
    }
    let path = file.path(&dir, id);
    if file.cached(&path).await {
        active(tg, handles).await?;
        return Ok(Some(path.to_string_lossy().into_owned()));
    }
    let flight_key: ArtworkFlightKey = (scope.clone(), key, animated);
    let loaded = flights_for_slot(&scope.slot).run(flight_key, || async {
            let request = Request {
                tg,
                registry,
                handles,
                peer,
                scope,
                id,
                animated,
            };
            let fetched = if let Some(source) = registry
                .get(scope, key)
                .and_then(|asset| asset.source(animated).cloned())
            {
                media::with_fresh_reference(
                    source,
                    |src| request.fetch(&dir, src),
                    |_| request.refresh(hint.origin),
                )
                .await?
            } else if let Some(source) = request.refresh(hint.origin).await? {
                request.fetch(&dir, source).await?
            } else {
                return Ok(None);
            };
            Ok(Some(fetched.to_string_lossy().into_owned()))
        }).await?;
    active(tg, handles).await?;
    Ok(loaded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile_media::tests::{gifts, ordinary, scope, song};

    fn cached(w: i32, h: i32, bytes: &[u8]) -> tl::enums::PhotoSize {
        tl::types::PhotoCachedSize {
            r#type: "s".into(),
            w,
            h,
            bytes: bytes.to_vec(),
        }
        .into()
    }

    fn stripped(bytes: &[u8]) -> tl::enums::PhotoSize {
        tl::types::PhotoStrippedSize {
            r#type: "i".into(),
            bytes: bytes.to_vec(),
        }
        .into()
    }

    #[test]
    fn inline_music_cover_prefers_cached_then_stripped_when_a_remote_thumb_is_absent() {
        let registry = ProfileMedia::default();
        let mut doc = song(92);
        let jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\xff\xd9";
        let small = stripped(&[1, 14, 11, 1, 2, 3]);
        let full = cached(28, 22, jpeg);
        doc.thumbs
            .as_mut()
            .unwrap()
            .extend([small.clone(), full.clone()]);
        registry.track(&scope(), &doc.clone().into(), 0).unwrap();
        let remote = registry.get(&scope(), 92).unwrap().image.unwrap();
        assert!(remote.to_raw_input_location().is_some());
        assert!(remote.to_data().is_none());
        doc.thumbs = Some(vec![small.clone(), full]);
        let track = registry.track(&scope(), &doc.clone().into(), 0).unwrap();
        assert_eq!(track.cover.as_deref(), Some("92"));
        let frame = registry.get(&scope(), 92).unwrap().image.unwrap();
        assert_eq!(frame.ext, "jpg");
        assert_eq!(frame.size(), Some(jpeg.len()));
        assert_eq!(frame.to_data().as_deref(), Some(&jpeg[..]));
        assert!(frame.to_raw_input_location().is_none());
        doc.thumbs = Some(vec![small]);
        let track = registry.track(&scope(), &doc.into(), 0).unwrap();
        assert_eq!(track.cover.as_deref(), Some("92"));
        let frame = registry.get(&scope(), 92).unwrap().image.unwrap();
        let bytes = frame.to_data().unwrap();
        assert!(bytes.starts_with(&[0xff, 0xd8]) && bytes.ends_with(&[0xff, 0xd9]));
        assert_eq!((frame.width, frame.height, frame.ext), (11, 14, "jpg"));
        assert_eq!((bytes[166], bytes[164]), (11, 14));
        assert_eq!(frame.size(), Some(bytes.len()));
        assert!(frame.to_raw_input_location().is_none());
    }

    #[test]
    fn inline_gift_cover_uses_the_real_frame_type_and_keeps_the_animation() {
        let registry = ProfileMedia::default();
        let mut doc = song(93);
        doc.mime_type = "application/x-tgsticker".into();
        doc.size = 4200;
        doc.attributes.clear();
        let webp = b"RIFF\x10\0\0\0WEBPVP8 ";
        doc.thumbs = Some(vec![cached(32, 32, webp)]);
        let key = registry.artwork(&scope(), &doc.into(), &Arc::new(GiftQuery::default()));
        assert_eq!(key, (Some("93".into()), Some("tgs".into())));
        let asset = registry.get(&scope(), 93).unwrap();
        assert_eq!(asset.image.as_ref().unwrap().ext, "webp");
        assert_eq!(asset.image.unwrap().to_data().as_deref(), Some(&webp[..]));
        assert!(asset.animation.unwrap().to_raw_input_location().is_some());
    }

    #[test]
    fn inline_thumbs_ignore_empty_oversized_and_unsupported_previews() {
        let registry = ProfileMedia::default();
        let mut doc = song(94);
        doc.thumbs = Some(vec![
            stripped(&[1, 2]),
            stripped(&[1, 0, 2, 3]),
            stripped(&[0, 1, 1, 9]),
            cached(-1, 5, b"\xff\xd8\xff\x01"),
            cached(42, 42, b"unsupported"),
            cached(500, 500, &vec![1; 130_000]),
        ]);
        let track = registry.track(&scope(), &doc.into(), 0).unwrap();
        assert!(track.cover.is_none());
    }

    #[tokio::test]
    async fn a_cached_cover_outlives_full_references_but_not_its_account_or_peer() {
        let reg = ProfileMedia::default();
        let owner = scope();
        reg.track(&owner, &song(1).into(), 0).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "alpha-cover-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let file = reg.hint(&owner, 1).unwrap().file(false).unwrap();
        let path = file.path(&dir, 1);
        std::fs::write(&path, vec![8; 4000]).unwrap();
        for n in 1..=264 {
            reg.track(&owner, &song(n + 1).into(), n as i32).unwrap();
        }
        assert!(reg.get(&owner, 1).is_none());
        let still = reg.hint(&owner, 1).unwrap();
        assert_eq!(still.origin, Origin::Music(0));
        assert!(still.file(true).is_none());
        let info = still.file(false).unwrap();
        assert!(info.cached(&info.path(&dir, 1)).await);
        std::fs::write(&path, vec![8; 3999]).unwrap();
        assert!(!info.cached(&path).await);
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        for foreign in [
            Scope {
                slot: "b".into(),
                ..scope()
            },
            Scope {
                peer: 22,
                ..scope()
            },
            Scope {
                generation: 5,
                ..scope()
            },
        ] {
            assert!(reg.hint(&foreign, 1).is_none());
        }
        assert!(restore_music(&reg, &owner, 1, 0, &song(123).into()).is_none());
        assert!(restore_music(&reg, &owner, 1, 0, &song(1).into()).is_some());
    }

    #[test]
    fn delayed_page_cannot_retire_fresh_metadata_or_resurrect_previous_login() {
        let reg = ProfileMedia::default();
        let newer = Scope {
            generation: 5,
            peer: 77,
            ..scope()
        };
        reg.track(&scope(), &song(42).into(), 0).unwrap();
        reg.track(&newer, &song(99).into(), 0).unwrap();
        reg.track(&scope(), &song(27).into(), 1).unwrap();
        assert!(reg.hint(&scope(), 42).is_none());
        assert!(reg.get(&scope(), 27).is_none());
        assert!(reg.hint(&scope(), 27).is_none());
        assert!(reg.get(&newer, 99).is_some());
        assert!(reg.hint(&newer, 99).is_some());
    }

    #[test]
    fn refreshing_a_gift_keeps_query_and_does_not_reuse_a_removed_or_hidden_document() {
        let reg = ProfileMedia::default();
        let query = Arc::new(GiftQuery {
            offset: "second".into(),
            collection_id: Some(5),
            by_value: true,
        });
        let asset = restore_gift(
            &reg,
            &scope(),
            2471,
            query.clone(),
            gifts(vec![ordinary()], None),
        );
        assert!(asset.is_some());
        assert_eq!(
            reg.hint(&scope(), 2471).unwrap().origin,
            Origin::Gift(query.clone())
        );
        for page in [
            gifts(vec![], None),
            gifts(
                vec![tl::types::SavedStarGift {
                    unsaved: true,
                    ..ordinary()
                }],
                None,
            ),
        ] {
            assert!(restore_gift(&reg, &scope(), 2471, query.clone(), page).is_none());
        }
    }

    #[test]
    fn shared_artwork_preserves_gift_and_both_collection_refresh_routes() {
        for gift_first in [true, false] {
            let registry = ProfileMedia::default();
            let owner = scope();
            let query = Arc::new(GiftQuery::default());
            let gift = || {
                gift_page(
                    &registry,
                    &owner,
                    query.clone(),
                    &gifts(vec![ordinary()], None),
                )
                .gifts
                .remove(0)
                .artwork
                .unwrap()
            };
            let albums = || {
                let mut doc = song(2471);
                doc.mime_type = "application/x-tgsticker".into();
                doc.attributes.clear();
                doc.thumbs = None;
                doc.size = 7000;
                let collections = [4, 8]
                    .into_iter()
                    .map(|collection_id| {
                        tl::types::StarGiftCollection {
                            collection_id,
                            title: "Подарки".into(),
                            gifts_count: 1,
                            hash: 42,
                            icon: Some(doc.clone().into()),
                        }
                        .into()
                    })
                    .collect();
                gift_collections(
                    &registry,
                    &owner,
                    tl::types::payments::StarGiftCollections { collections }.into(),
                )
                .unwrap()
            };
            let (card, tabs) = if gift_first {
                (gift(), albums())
            } else {
                let icons = albums();
                (gift(), icons)
            };
            assert_eq!(
                registry.hint(&owner, 2471).unwrap().origin,
                Origin::Gift(query.clone())
            );
            assert_eq!(card, "2471");
            assert_eq!(tabs.len(), 2);
            assert!(registry.get(&owner, 2471).unwrap().image.is_some());
            for tab in &tabs {
                let key = ArtworkKey::parse(tab.icon.as_deref().unwrap()).unwrap();
                assert_eq!(key, ArtworkKey::icon(2471, tab.id));
                assert_eq!(
                    registry.hint(&owner, key).unwrap().origin,
                    Origin::Collection(tab.id)
                );
                assert!(registry.get(&owner, key).unwrap().image.is_none());
            }
            for id in 1..=MAX_REFERENCES {
                registry.track(&owner, &song(id as i64).into(), 0).unwrap();
            }
            assert!(registry.get(&owner, 2471).is_none());
            assert_eq!(
                registry.hint(&owner, 2471).unwrap().origin,
                Origin::Gift(query)
            );
            for tab in &tabs {
                let key = ArtworkKey::icon(2471, tab.id);
                assert!(registry.get(&owner, key).is_none());
                assert_eq!(
                    registry.hint(&owner, key).unwrap().origin,
                    Origin::Collection(tab.id)
                );
            }
        }
    }

    #[test]
    fn collection_keys_round_trip_and_do_not_alias_numeric_documents() {
        for id in [123, -12, i64::MIN, i64::MAX] {
            for key in [ArtworkKey::from(id), ArtworkKey::icon(id, i32::MAX)] {
                assert_eq!(ArtworkKey::parse(&key.encode()).unwrap(), key);
            }
        }
        for malformed in [
            "c",
            "c:4",
            "c0:4",
            "c-1:4",
            "c01:4",
            "c9:",
            "c9:0",
            "c9:04",
            "c9:4:1",
            "c2147483648:4",
            "c9:9223372036854775808",
        ] {
            assert!(ArtworkKey::parse(malformed).is_err(), "{malformed}");
        }
    }

    #[test]
    fn a_collection_icon_must_still_belong_to_the_requested_collection() {
        let registry = ProfileMedia::default();
        let response = |collection_id, id, count| {
            let mut doc = song(id);
            doc.mime_type = "application/x-tgsticker".into();
            doc.thumbs = None;
            doc.size = 7000;
            doc.attributes.clear();
            tl::types::payments::StarGiftCollections {
                collections: vec![
                    tl::types::StarGiftCollection {
                        collection_id,
                        title: "Июнь".into(),
                        gifts_count: count,
                        hash: 42,
                        icon: Some(doc.into()),
                    }
                    .into(),
                ],
            }
            .into()
        };
        let collections = gift_collections(&registry, &scope(), response(4, 123, 3)).unwrap();
        assert_eq!(collections[0].icon.as_deref(), Some("c4:123"));
        let key = ArtworkKey::icon(123, 4);
        assert_eq!(collections[0].animation.as_deref(), Some("tgs"));
        assert_eq!(
            registry.hint(&scope(), key).unwrap().origin,
            Origin::Collection(4)
        );
        let refresh = |c, id, count| {
            restore_icon(&registry, &scope(), 123, 4, response(c, id, count)).unwrap()
        };
        assert!(refresh(4, 123, 3).unwrap().animation.is_some());
        assert!(refresh(4, 124, 3).is_none());
        assert!(refresh(5, 123, 3).is_none());
        assert!(refresh(4, 123, 0).is_none());
        assert!(
            registry
                .get(
                    &Scope {
                        peer: 24,
                        ..scope()
                    },
                    key
                )
                .is_none()
        );
        assert!(
            registry
                .get(
                    &Scope {
                        generation: 5,
                        ..scope()
                    },
                    key
                )
                .is_none()
        );
    }

    #[test]
    fn no_thumbnail_tgs_can_render_its_first_frame_but_oversize_and_non_stickers_are_ignored() {
        let registry = ProfileMedia::default();
        let query = Arc::new(GiftQuery::default());
        let mut doc = song(78);
        doc.attributes.clear();
        doc.thumbs = None;
        doc.mime_type = "application/x-tgsticker".into();
        assert!(media::gift_animation(&doc).is_none());
        doc.size = 7400;
        let (key, ext) = registry.artwork(&scope(), &doc.clone().into(), &query);
        assert_eq!(key.as_deref(), Some("78"));
        assert_eq!(ext.as_deref(), Some("tgs"));
        let hint = registry.hint(&scope(), 78).unwrap();
        assert!(hint.file(false).is_none());
        assert_eq!(hint.file(true).unwrap().length, Some(7400));
        doc.mime_type = "video/webm".into();
        assert_eq!(media::gift_animation(&doc).unwrap().ext, "webm");
        doc.mime_type = "text/html".into();
        assert!(media::gift_animation(&doc).is_none());
    }
}

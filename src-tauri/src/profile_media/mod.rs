//! Read-only public profile media. Only presentation fields cross IPC. Telegram
//! document references stay in memory, scoped to one account lifecycle and peer.

mod artwork;
pub(crate) mod groups;
pub(crate) mod photos;
pub(crate) mod stream;
#[cfg(test)]
mod tests;

use crate::{
    chats,
    commands::ensure_main_window,
    download,
    error::UiError,
    media,
    tg::{Handles, Telegram},
};
use artwork::{Asset, Origin, References};
use grammers_client::{media::Downloadable, tl};
use grammers_session::types::{PeerId, PeerKind, PeerRef};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use std::{collections::VecDeque, sync::Arc};
use tauri::State;

const MUSIC_PAGE: i32 = 24;
const GIFTS_PAGE: i32 = 24;
const MAX_CURSOR_BYTES: usize = 1024;
const MAX_REFERENCES: usize = 256;

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileShowcase {
    pub music: Option<ProfileTrack>,
    pub gift_count: i32,
    pub channel: Option<ProfileChannel>,
    pub accent: Option<String>,
    pub dark_accent: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileChannel {
    pub id: i64,
    pub title: String,
    pub photo_id: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileTrack {
    pub id: String,
    pub title: String,
    pub artist: Option<String>,
    pub duration: i32,
    pub cover: Option<String>,
    pub position: i32,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileMusicPage {
    pub tracks: Vec<ProfileTrack>,
    pub total: i32,
    pub next_offset: Option<i32>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ProfileRarity {
    Permille(i32),
    Uncommon,
    Rare,
    Epic,
    Legendary,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileGiftCollection {
    pub id: i32,
    pub title: String,
    pub count: i32,
    pub icon: Option<String>,
    pub animation: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileGift {
    pub key: String,
    pub title: String,
    pub number: Option<i32>,
    pub artwork: Option<String>,
    pub animation: Option<String>,
    pub pattern: Option<String>,
    pub pattern_animation: Option<String>,
    pub pattern_color: Option<String>,
    pub text_color: Option<String>,
    pub model_rarity: Option<ProfileRarity>,
    pub symbol_rarity: Option<ProfileRarity>,
    pub backdrop_rarity: Option<ProfileRarity>,
    pub issued: Option<i32>,
    pub supply: Option<i32>,
    pub date: i32,
    pub pinned: bool,
    pub model: Option<String>,
    pub symbol: Option<String>,
    pub backdrop: Option<String>,
    pub center: Option<String>,
    pub edge: Option<String>,
    pub sender: Option<String>,
    pub sender_id: Option<i64>,
    pub anonymous: bool,
    pub stars: Option<String>,
    pub slug: Option<String>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfileGiftPage {
    pub gifts: Vec<ProfileGift>,
    pub total: i32,
    pub next_offset: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct Scope {
    slot: String,
    generation: u64,
    peer: i64,
}

impl Scope {
    fn new(handles: &Handles, peer: i64) -> Self {
        Self {
            slot: handles.slot.clone(),
            generation: handles.generation,
            peer,
        }
    }
}

#[derive(Default)]
pub(crate) struct ProfileMedia {
    entries: Mutex<References>,
    /// Photo generation floor and references share a lock so a delayed page
    /// cannot insert after `forget_slot` has retired its account generation.
    photo_generations: Mutex<FxHashMap<String, u64>>,
    photos: Mutex<VecDeque<(Scope, i64, media::ImageSource)>>,
    /// Playback issuance has the same stale-response race as paged metadata.
    playback_generations: Mutex<FxHashMap<String, u64>>,
    playing: Mutex<VecDeque<stream::Playback>>,
}

impl ProfileMedia {
    /// Drop all slot-scoped profile media references when its account
    /// lifecycle advances. The generation floor rejects late pages from the
    /// retired login while allowing the new checkout to populate fresh data.
    pub(crate) fn forget_slot(&self, slot: &str, generation: u64) {
        artwork::forget_slot(slot);
        self.entries.lock().forget_slot(slot, generation);
        {
            let mut generations = self.photo_generations.lock();
            let floor = generations.entry(slot.to_owned()).or_insert(generation);
            *floor = (*floor).max(generation);
            let floor = *floor;
            self.photos
                .lock()
                .retain(|(scope, _, _)| scope.slot != slot || scope.generation >= floor);
        }
        self.forget_playback_slot(slot, generation);
    }

    fn track(
        &self,
        scope: &Scope,
        document: &tl::enums::Document,
        position: i32,
    ) -> Option<ProfileTrack> {
        use tl::enums::DocumentAttribute as Attr;
        let tl::enums::Document::Document(doc) = document else {
            return None;
        };
        let attr = doc.attributes.iter().find_map(|a| match a {
            Attr::Audio(audio) if !audio.voice => Some(audio),
            _ => None,
        })?;
        let audio = stream::Audio::from_document(doc)?;
        let title = label(attr.title.as_deref())
            .or_else(|| {
                doc.attributes.iter().find_map(|a| match a {
                    Attr::Filename(name) => {
                        let part = name.file_name.rsplit(['/', '\\']).next()?;
                        label(Some(part.rsplit_once('.').map_or(part, |(stem, _)| stem)))
                    }
                    _ => None,
                })
            })
            .unwrap_or_else(|| "Без названия".into());
        let image = artwork::thumbnail(doc);
        let cover = image.as_ref().map(|_| doc.id.to_string());
        self.register(
            scope,
            doc.id.into(),
            Origin::Music(position),
            Asset {
                image,
                animation: None,
                audio: Some(audio),
            },
        );
        Some(ProfileTrack {
            id: doc.id.to_string(),
            title,
            artist: label(attr.performer.as_deref()),
            duration: attr.duration.max(0),
            cover,
            position,
        })
    }
}

fn label(value: Option<&str>) -> Option<String> {
    let raw = value?.trim();
    (!raw.is_empty()).then(|| raw.chars().take(256).collect())
}

fn rgb(value: i32) -> String {
    format!("#{:06x}", value & 0xff_ffff)
}

fn current(tg: &Telegram, handles: &Handles) -> Result<(), UiError> {
    media::ensure_account_current(tg, &handles.slot, handles.generation)?;
    if !tg.settings.profile_media_allowed() {
        return Err(UiError::new("PROFILE_UNAVAILABLE", "Профиль недоступен"));
    }
    Ok(())
}

async fn active(tg: &Telegram, handles: &Handles) -> Result<(), UiError> {
    if tg.active_slot_name().await != handles.slot {
        return Err(UiError::new("PROFILE_UNAVAILABLE", "Профиль недоступен"));
    }
    current(tg, handles)
}

async fn checkout(tg: &Telegram, slot: &str, peer_id: i64) -> Result<(Handles, PeerRef), UiError> {
    if PeerId::user(peer_id).is_none() {
        return Err(UiError::new("PROFILE_UNAVAILABLE", "Профиль недоступен"));
    }
    checkout_peer(tg, slot, peer_id).await
}

async fn checkout_peer(tg: &Telegram, slot: &str, peer_id: i64) -> Result<(Handles, PeerRef), UiError> {
    crate::tg::validate_slot(slot)?;
    if PeerId::from_bot_api_dialog_id(peer_id).is_none() || tg.active_slot_name().await != slot {
        return Err(UiError::new("PROFILE_UNAVAILABLE", "Профиль недоступен"));
    }
    let handles = tg.handles_for(slot).await?;
    current(tg, &handles)?;
    let peer = chats::resolve_peer(&handles, peer_id).await?;
    active(tg, &handles).await?;
    if PeerId::from_bot_api_dialog_id(peer_id) != Some(peer.id) {
        return Err(UiError::new("PROFILE_UNAVAILABLE", "Профиль недоступен"));
    }
    Ok((handles, peer))
}

pub(crate) async fn showcase(
    registry: &ProfileMedia,
    handles: &Handles,
    peer_id: i64,
    user: &tl::types::UserFull,
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) -> Option<ProfileShowcase> {
    let scope = Scope::new(handles, peer_id);
    let music = user
        .saved_music
        .as_ref()
        .and_then(|doc| registry.track(&scope, doc, 0));
    let gift_count = user.stargifts_count.unwrap_or_default().max(0);
    let channel = user.personal_channel_id.and_then(|id| {
        let peer = PeerId::channel(id)?;
        chats.iter().find_map(|item| match item {
            tl::enums::Chat::Channel(c) if c.id == id && c.broadcast && !c.megagroup => {
                let photo_id = match &c.photo {
                    tl::enums::ChatPhoto::Photo(p) => Some(p.photo_id.to_string()),
                    _ => None,
                };
                Some(ProfileChannel {
                    id: chats::dialog_id(peer),
                    title: label(Some(&c.title))?,
                    photo_id,
                })
            }
            _ => None,
        })
    });
    let channel = if let Some(channel) = channel {
        chats::cache_raw_peers(handles, users, chats).await;
        chats::resolve_peer(handles, channel.id)
            .await
            .ok()
            .map(|_| channel)
    } else {
        None
    };
    let (accent, dark_accent) = users
        .iter()
        .find_map(|item| match item {
            tl::enums::User::User(u) if u.id == user.id => match u.profile_color.as_ref()? {
                tl::enums::PeerColor::Collectible(c) => {
                    Some((Some(rgb(c.accent_color)), c.dark_accent_color.map(rgb)))
                }
                _ => None,
            },
            _ => None,
        })
        .unwrap_or_default();
    (music.is_some() || gift_count > 0 || channel.is_some() || accent.is_some()).then_some(
        ProfileShowcase {
            music,
            gift_count,
            channel,
            accent,
            dark_accent,
        },
    )
}

fn invalid_page() -> UiError {
    UiError::new("PROFILE_PAGE", "Не удалось загрузить страницу профиля")
}

fn music_page(
    registry: &ProfileMedia,
    scope: &Scope,
    offset: i32,
    response: tl::enums::users::SavedMusic,
) -> Result<ProfileMusicPage, UiError> {
    let tl::enums::users::SavedMusic::Music(page) = response else {
        // We never submit a cached hash, so there is no local page to reuse.
        return Err(invalid_page());
    };
    // The Telegram offset counts raw documents, including unplayable entries.
    let length = i32::try_from(page.documents.len()).map_err(|_| invalid_page())?;
    let after = offset.checked_add(length).ok_or_else(invalid_page)?;
    let tracks = page
        .documents
        .iter()
        .enumerate()
        .filter_map(|(index, doc)| registry.track(scope, doc, offset + index as i32))
        .collect();
    Ok(ProfileMusicPage {
        tracks,
        total: page.count.max(after),
        next_offset: (length > 0 && after < page.count).then_some(after),
    })
}

async fn fetch_music(
    handles: &Handles,
    peer: &PeerRef,
    offset: i32,
    limit: i32,
) -> Result<tl::enums::users::SavedMusic, UiError> {
    if offset < 0 || offset > i32::MAX - MUSIC_PAGE {
        return Err(invalid_page());
    }
    download::timed("profile music", download::METADATA_TIMEOUT, async {
        Ok(handles
            .client
            .invoke(&tl::functions::users::GetSavedMusic {
                id: peer.into(),
                offset,
                limit,
                hash: 0,
            })
            .await?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn profile_music(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
    offset: i32,
) -> Result<ProfileMusicPage, UiError> {
    ensure_main_window(&window)?;
    let (handles, peer) = checkout(&tg, &slot, peer_id).await?;
    let response = fetch_music(&handles, &peer, offset, MUSIC_PAGE).await?;
    active(&tg, &handles).await?;
    music_page(&registry, &Scope::new(&handles, peer_id), offset, response)
}

fn sender_name(
    sender: &tl::enums::Peer,
    users: &[tl::enums::User],
    chats: &[tl::enums::Chat],
) -> Option<String> {
    match sender {
        tl::enums::Peer::User(p) => users.iter().find_map(|item| match item {
            tl::enums::User::User(u) if p.user_id == u.id && !u.deleted => {
                let name = format!(
                    "{} {}",
                    u.first_name.as_deref().unwrap_or_default(),
                    u.last_name.as_deref().unwrap_or_default()
                );
                label(Some(&name)).or_else(|| label(u.username.as_deref()))
            }
            _ => None,
        }),
        tl::enums::Peer::Channel(p) => chats.iter().find_map(|item| match item {
            tl::enums::Chat::Channel(c) if c.id == p.channel_id => label(Some(&c.title)),
            _ => None,
        }),
        tl::enums::Peer::Chat(p) => chats.iter().find_map(|item| match item {
            tl::enums::Chat::Chat(c) if c.id == p.chat_id => label(Some(&c.title)),
            _ => None,
        }),
    }
}

fn gift_key(saved: &tl::types::SavedStarGift, offset: &str, index: usize) -> String {
    if let tl::enums::StarGift::Unique(gift) = &saved.gift {
        return format!("u{}", gift.id);
    }
    if let Some(id) = saved.saved_id {
        return format!("s{id}");
    }
    if let Some(id) = saved.msg_id {
        return format!("m{id}");
    }
    // Ordinary gifts share a catalogue ID. Even at identical timestamps these
    // may be two different copies. Preserve both when there is no receipt ID.
    format!("p{offset}:{index}")
}

fn gift_page(
    registry: &ProfileMedia,
    scope: &Scope,
    query: Arc<GiftQuery>,
    page: &tl::types::payments::SavedStarGifts,
) -> ProfileGiftPage {
    let offset = query.offset.as_str();
    let mut gifts = Vec::new();
    for (index, item) in page.gifts.iter().enumerate() {
        let tl::enums::SavedStarGift::Gift(saved) = item;
        if saved.unsaved || saved.refunded {
            continue;
        }
        // Telegram can still include from_id on an anonymous receipt. Only link
        // an explicitly visible, non-deleted peer supplied with this page.
        let from = saved.from_id.as_ref().filter(|_| !saved.name_hidden);
        let sender = from.and_then(|peer| sender_name(peer, &page.users, &page.chats));
        let sender_id = from
            .filter(|_| sender.is_some())
            .map(chats::raw_peer_dialog_id)
            .filter(|id| *id != 0);
        let mut gift = ProfileGift {
            key: gift_key(saved, offset, index),
            title: "Подарок".into(),
            number: None,
            artwork: None,
            animation: None,
            pattern: None,
            pattern_animation: None,
            pattern_color: None,
            text_color: None,
            model_rarity: None,
            symbol_rarity: None,
            backdrop_rarity: None,
            issued: None,
            supply: None,
            date: saved.date,
            pinned: saved.pinned_to_top && matches!(saved.gift, tl::enums::StarGift::Unique(_)),
            model: None,
            symbol: None,
            backdrop: None,
            center: None,
            edge: None,
            anonymous: saved.name_hidden,
            sender,
            sender_id,
            stars: None,
            slug: None,
        };
        match &saved.gift {
            tl::enums::StarGift::Gift(ordinary) => {
                if let Some(name) = label(ordinary.title.as_deref()) {
                    gift.title = name;
                }
                gift.stars = (ordinary.stars > 0).then(|| ordinary.stars.to_string());
                (gift.artwork, gift.animation) = registry.artwork(scope, &ordinary.sticker, &query);
                gift.supply = ordinary.availability_total.filter(|n| *n > 0);
                if let Some(tl::enums::StarGiftBackground::Background(bg)) = &ordinary.background {
                    gift.center = Some(rgb(bg.center_color));
                    gift.edge = Some(rgb(bg.edge_color));
                    gift.text_color = Some(rgb(bg.text_color));
                }
            }
            tl::enums::StarGift::Unique(unique) => {
                if unique.burned {
                    continue;
                }
                if let Some(name) = label(Some(&unique.title)) {
                    gift.title = name;
                }
                gift.number = (unique.num > 0).then_some(unique.num);
                gift.issued =
                    (unique.availability_issued > 0).then_some(unique.availability_issued);
                gift.supply = (unique.availability_total > 0).then_some(unique.availability_total);
                gift.slug = label(Some(&unique.slug)).filter(|slug| {
                    slug.len() <= 120
                        && slug.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                });
                for attribute in &unique.attributes {
                    use tl::enums::StarGiftAttribute as Attr;
                    match attribute {
                        Attr::Model(model) => {
                            (gift.artwork, gift.animation) =
                                registry.artwork(scope, &model.document, &query);
                            gift.model_rarity = rarity(&model.rarity);
                            gift.model = label(Some(&model.name));
                        }
                        Attr::Pattern(pattern) => {
                            gift.symbol = label(Some(&pattern.name));
                            gift.symbol_rarity = rarity(&pattern.rarity);
                            (gift.pattern, gift.pattern_animation) =
                                registry.artwork(scope, &pattern.document, &query);
                        }
                        Attr::Backdrop(bg) => {
                            gift.backdrop = label(Some(&bg.name));
                            gift.backdrop_rarity = rarity(&bg.rarity);
                            gift.pattern_color = Some(rgb(bg.pattern_color));
                            gift.text_color = Some(rgb(bg.text_color));
                            gift.center = Some(rgb(bg.center_color));
                            gift.edge = Some(rgb(bg.edge_color));
                        }
                        // OriginalDetails may contain a private inscription or sender.
                        Attr::OriginalDetails(_) => {}
                    }
                }
            }
        }
        gifts.push(gift);
    }
    if !query.by_value && query.collection_id.is_none() {
        gifts.sort_by_key(|gift| !gift.pinned);
    }
    let next_offset = page
        .next_offset
        .as_ref()
        .filter(|next| {
            !next.is_empty() && next.as_str() != offset && next.len() <= MAX_CURSOR_BYTES
        })
        .cloned();
    let total = if offset.is_empty() && next_offset.is_none() {
        gifts.len() as i32
    } else {
        page.count.max(gifts.len() as i32)
    };
    ProfileGiftPage {
        gifts,
        total,
        next_offset,
    }
}

fn rarity(input: &tl::enums::StarGiftAttributeRarity) -> Option<ProfileRarity> {
    use tl::enums::StarGiftAttributeRarity as R;
    Some(match input {
        R::Rarity(r) if (0..=1000).contains(&r.permille) => ProfileRarity::Permille(r.permille),
        R::Rarity(_) => return None,
        R::Uncommon => ProfileRarity::Uncommon,
        R::Rare => ProfileRarity::Rare,
        R::Epic => ProfileRarity::Epic,
        R::Legendary => ProfileRarity::Legendary,
    })
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct GiftQuery {
    offset: String,
    collection_id: Option<i32>,
    by_value: bool,
}

impl GiftQuery {
    fn request(
        &self,
        peer: &PeerRef,
    ) -> Result<tl::functions::payments::GetSavedStarGifts, UiError> {
        if self.offset.len() > MAX_CURSOR_BYTES || self.collection_id.is_some_and(|id| id <= 0) {
            return Err(invalid_page());
        }
        Ok(tl::functions::payments::GetSavedStarGifts {
            exclude_unsaved: true,
            exclude_saved: false,
            exclude_unlimited: false,
            exclude_unique: false,
            sort_by_value: self.by_value,
            exclude_upgradable: false,
            exclude_unupgradable: false,
            peer_color_available: false,
            exclude_hosted: false,
            peer: peer.into(),
            collection_id: self.collection_id,
            offset: self.offset.clone(),
            limit: GIFTS_PAGE,
        })
    }
}

async fn fetch_gifts(
    handles: &Handles,
    peer: &PeerRef,
    query: &GiftQuery,
) -> Result<tl::types::payments::SavedStarGifts, UiError> {
    let request = query.request(peer)?;
    let tl::enums::payments::SavedStarGifts::Gifts(page) =
        download::timed("profile gifts", download::METADATA_TIMEOUT, async {
            handles.client.invoke(&request).await.map_err(UiError::from)
        })
        .await?;
    Ok(page)
}

// A gift sender is often absent from the user's dialogs. Keep only the
// referenced public peers for the account's local, typed Telegram peer cache.
fn retain_gift_senders(
    raw: &mut tl::types::payments::SavedStarGifts,
    page: &ProfileGiftPage,
) -> FxHashSet<i64> {
    let ids: FxHashSet<_> = page
        .gifts
        .iter()
        .filter_map(|gift| gift.sender_id)
        .collect();
    raw.users.retain(|user| {
        matches!(user, tl::enums::User::User(u) if u.id > 0 && !u.deleted && ids.contains(&u.id))
    });
    raw.chats.retain(|chat| {
        let id = match chat {
            tl::enums::Chat::Chat(c) => PeerId::chat(c.id),
            tl::enums::Chat::Channel(c) => PeerId::channel(c.id),
            _ => None,
        };
        id.is_some_and(|id| ids.contains(&chats::dialog_id(id)))
    });
    ids
}

#[tauri::command]
pub(crate) async fn profile_gifts(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
    offset: String,
    collection_id: Option<i32>,
    by_value: Option<bool>,
) -> Result<ProfileGiftPage, UiError> {
    ensure_main_window(&window)?;
    let query = Arc::new(GiftQuery {
        offset,
        collection_id,
        by_value: by_value.unwrap_or(false),
    });
    let (handles, peer) = checkout(&tg, &slot, peer_id).await?;
    let mut raw = fetch_gifts(&handles, &peer, &query).await?;
    active(&tg, &handles).await?;
    let mut page = gift_page(&registry, &Scope::new(&handles, peer_id), query, &raw);
    let senders = retain_gift_senders(&mut raw, &page);
    if !senders.is_empty() {
        chats::cache_raw_peers(&handles, &raw.users, &raw.chats).await;
        // A minimal peer without a usable local reference can still have a
        // display name. Preserve its label but don't expose a dead link.
        for id in senders {
            if chats::resolve_peer(&handles, id).await.is_err() {
                for gift in &mut page.gifts {
                    if gift.sender_id == Some(id) {
                        gift.sender_id = None;
                    }
                }
            }
        }
        active(&tg, &handles).await?;
    }
    Ok(page)
}

fn gift_collections(
    registry: &ProfileMedia,
    scope: &Scope,
    response: tl::enums::payments::StarGiftCollections,
) -> Result<Vec<ProfileGiftCollection>, UiError> {
    let tl::enums::payments::StarGiftCollections::Collections(result) = response else {
        return Err(invalid_page());
    };
    let mut seen = std::collections::HashSet::new();
    Ok(result
        .collections
        .into_iter()
        .filter_map(|tl::enums::StarGiftCollection::Collection(c)| {
            let title = label(Some(&c.title))?;
            if c.collection_id <= 0 || c.gifts_count <= 0 || !seen.insert(c.collection_id) {
                return None;
            }
            let (icon, animation) = c.icon.as_ref().map_or((None, None), |document| {
                registry.sticker(scope, document, Origin::Collection(c.collection_id))
            });
            Some(ProfileGiftCollection {
                id: c.collection_id,
                title,
                count: c.gifts_count,
                icon,
                animation,
            })
        })
        .collect())
}

async fn fetch_collections(
    handles: &Handles,
    peer: &PeerRef,
) -> Result<tl::enums::payments::StarGiftCollections, UiError> {
    let request = tl::functions::payments::GetStarGiftCollections {
        peer: peer.into(),
        hash: 0,
    };
    download::timed("profile collections", download::METADATA_TIMEOUT, async {
        handles.client.invoke(&request).await.map_err(UiError::from)
    })
    .await
}

#[tauri::command]
pub(crate) async fn profile_gift_collections(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
) -> Result<Vec<ProfileGiftCollection>, UiError> {
    ensure_main_window(&window)?;
    let (handles, peer) = checkout(&tg, &slot, peer_id).await?;
    let response = fetch_collections(&handles, &peer).await?;
    active(&tg, &handles).await?;
    gift_collections(&registry, &Scope::new(&handles, peer_id), response)
}

#[tauri::command]
pub(crate) async fn profile_artwork(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
    document_id: String,
    animation: Option<bool>,
) -> Result<Option<String>, UiError> {
    ensure_main_window(&window)?;
    let key = artwork::ArtworkKey::parse(&document_id)?;
    let (handles, peer) = checkout(&tg, &slot, peer_id).await?;
    artwork::load(
        &tg,
        &registry,
        &handles,
        &peer,
        &Scope::new(&handles, peer_id),
        key,
        animation.unwrap_or(false),
    )
    .await
}

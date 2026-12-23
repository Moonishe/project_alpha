//! What a message's attachment is, and how to fetch a picture of it.
//!
//! Only a screen-sized thumbnail is ever downloaded for display: full-size
//! originals would cost memory and traffic for no visible gain.

use std::path::Path;

use grammers_client::Client;
use grammers_client::media::{Downloadable, Media};
use grammers_client::message::Message;
use grammers_client::tl;
use grammers_session::types::PeerRef;

use crate::error::UiError;

/// Longest side, in pixels, of the thumbnail picked for display.
const MAX_THUMB_SIDE: i32 = 800;
/// Stickers have no meaningful size when the attribute is missing.
const STICKER_SIDE: i32 = 512;

#[derive(Clone)]
enum ImageRefresh {
    // ImageSource is also embedded in MediaInfo for plain text and avatars.
    // Only downloadable thumbnails need to keep a message for a retry.
    Message { message: std::sync::Arc<Message>, allow_ephemeral: bool },
    CustomEmoji(i64),
}

#[derive(Clone)]
enum Picture {
    Remote(tl::enums::InputFileLocation),
    Inline(std::sync::Arc<[u8]>),
}

/// A downloadable picture: a photo thumbnail, a static sticker or an avatar.
#[derive(Clone)]
pub struct ImageSource {
    location: Picture,
    dc_id: Option<i32>,
    refresh: Option<ImageRefresh>,
    /// Exact byte length when Telegram supplied it for this thumbnail/original.
    pub(crate) expected_size: Option<usize>,
    pub width: i32,
    pub height: i32,
    /// File extension matching the image format.
    pub ext: &'static str,
}

impl ImageSource {
    /// Use the pre-downloaded branch of SafeDownloadIter and the usual cache
    /// commit checks for embedded frames, without creating a file location.
    pub(crate) fn inline_preview(bytes: Vec<u8>, width: i32, height: i32, ext: &'static str) -> Self {
        Self {
            expected_size: Some(bytes.len()),
            location: Picture::Inline(bytes.into()),
            dc_id: None,
            refresh: None,
            width,
            height,
            ext,
        }
    }
}

impl Downloadable for ImageSource {
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        match &self.location {
            Picture::Remote(location) => Some(location.clone()),
            Picture::Inline(_) => None,
        }
    }

    fn to_data(&self) -> Option<Vec<u8>> {
        match &self.location {
            Picture::Remote(_) => None,
            Picture::Inline(bytes) => Some(bytes.to_vec()),
        }
    }

    fn dc_id(&self) -> Option<i32> {
        self.dc_id
    }

    fn size(&self) -> Option<usize> {
        self.expected_size
    }
}

pub struct MediaInfo {
    /// "text" for a plain message, otherwise the attachment type.
    pub kind: &'static str,
    /// Extension for the full file when the client can play or show it.
    pub file_ext: Option<&'static str>,
    pub image: Option<ImageSource>,
    pub file_name: String,
    pub file_size: i64,
    /// Seconds of audio or video; 0 when not known.
    pub duration: i32,
    /// Structured checklist payload when `kind` is "todo".
    pub todo: Option<crate::store::chats::TodoData>,
}

impl MediaInfo {
    fn plain(kind: &'static str) -> Self {
        Self {
            kind,
            file_ext: None,
            image: None,
            file_name: String::new(),
            file_size: 0,
            duration: 0,
            todo: None,
        }
    }
}

/// Only the thumbnail downloader needs a refresh payload. Move the message
/// into it once, after the TTL and media-kind checks have passed.
pub(crate) fn message_image(message: Message, allow_ephemeral: bool) -> Option<ImageSource> {
    let mut image = describe_with(&message, allow_ephemeral).image?;
    image.refresh = Some(ImageRefresh::Message {
        message: std::sync::Arc::new(message),
        allow_ephemeral,
    });
    Some(image)
}

/// Borrow the declared MIME type without reconstructing the entire document.
pub(crate) fn document_mime(media: &Media) -> Option<&str> {
    let raw = match media {
        Media::Document(doc) => &doc.raw.document,
        Media::Sticker(st) => &st.document.raw.document,
        _ => return None,
    };
    match raw {
        Some(tl::enums::Document::Document(doc)) if !doc.mime_type.is_empty() => {
            Some(&doc.mime_type)
        }
        _ => None,
    }
}

/// Describe media without retaining the message or including ephemeral files.
pub fn describe_meta(message: &Message) -> MediaInfo {
    describe_with(message, false)
}

/// Include self-destructing images and playable files only with explicit opt-in.
pub fn describe_with(message: &Message, allow_ephemeral: bool) -> MediaInfo {
    describe_media(message, message.media().as_ref(), allow_ephemeral)
}

/// Reuse the parsed media when the caller also needs the payload or MIME.
pub(crate) fn describe_media(
    message: &Message,
    media: Option<&Media>,
    allow_ephemeral: bool,
) -> MediaInfo {
    if let Some(action) = message.action() {
        return service_media(action);
    }
    match media {
        // A link preview is still an ordinary text message.
        Some(Media::WebPage(_)) => MediaInfo::plain("text"),
        None => match &message.raw {
            tl::enums::Message::Message(raw) => raw
                .media
                .as_ref()
                .map(describe_raw_media)
                .unwrap_or_else(|| MediaInfo::plain("text")),
            _ => MediaInfo::plain("text"),
        },
        Some(Media::Photo(photo)) => {
            let gated = photo.raw.ttl_seconds.is_some() && !allow_ephemeral;
            MediaInfo {
                file_ext: (!gated).then_some("jpg"),
                image: if gated {
                    None
                } else {
                    photo_image(&photo.raw)
                },
                ..MediaInfo::plain("photo")
            }
        }
        Some(Media::Document(document)) => {
            document_info_with(&document.raw, allow_ephemeral)
        }
        Some(Media::Sticker(sticker)) => {
            document_info_with(&sticker.document.raw, allow_ephemeral)
        }
        Some(Media::Contact(_)) => MediaInfo::plain("contact"),
        Some(Media::Poll(_)) => MediaInfo::plain("poll"),
        Some(Media::Geo(_) | Media::GeoLive(_) | Media::Venue(_)) => MediaInfo::plain("location"),
        Some(Media::Dice(_)) => MediaInfo::plain("dice"),
        Some(_) => MediaInfo::plain("media"),
    }
}

/// Service photos and gift previews use the exact locations carried by the action.
pub(crate) fn service_media(action: &tl::enums::MessageAction) -> MediaInfo {
    use tl::enums::MessageAction as Action;
    let image = match action {
        Action::ChatEditPhoto(photo) => match &photo.photo {
            tl::enums::Photo::Photo(photo) => photo_source(photo, MAX_THUMB_SIDE),
            _ => None,
        },
        Action::StarGift(gift) => gift_preview(&gift.gift),
        Action::StarGiftUnique(gift) => gift_preview(&gift.gift),
        _ => None,
    };
    MediaInfo { image, ..MediaInfo::plain("service") }
}

fn gift_preview(gift: &tl::enums::StarGift) -> Option<ImageSource> {
    let document = match gift {
        tl::enums::StarGift::Gift(gift) => Some(&gift.sticker),
        tl::enums::StarGift::Unique(gift) => gift.attributes.iter().find_map(|attribute| match attribute {
            tl::enums::StarGiftAttribute::Model(model) => Some(&model.document),
            _ => None,
        }),
    }?;
    match document {
        tl::enums::Document::Document(document) => document_thumb(document),
        _ => None,
    }
}

pub(crate) fn media_spoiler(media: Option<&tl::enums::MessageMedia>) -> bool {
    match media {
        Some(tl::enums::MessageMedia::Photo(photo)) => photo.spoiler,
        Some(tl::enums::MessageMedia::Document(document)) => document.spoiler,
        _ => false,
    }
}

/// Stable server-side identity for attachments whose local cache should survive
/// caption and thumbnail refreshes. Access hashes and file references are
/// deliberately excluded because Telegram can rotate them without replacing media.
pub(crate) fn stable_media_identity(media: Option<&tl::enums::MessageMedia>) -> Option<String> {
    fn photo_id(photo: &tl::enums::Photo) -> Option<i64> {
        match photo {
            tl::enums::Photo::Photo(photo) => Some(photo.id),
            tl::enums::Photo::Empty(_) => None,
        }
    }

    fn document_id(document: &tl::enums::Document) -> Option<i64> {
        match document {
            tl::enums::Document::Document(document) => Some(document.id),
            tl::enums::Document::Empty(_) => None,
        }
    }

    match media? {
        tl::enums::MessageMedia::Photo(photo) => {
            let photo_id = photo.photo.as_ref().and_then(photo_id);
            let video_id = photo.video.as_ref().and_then(document_id);
            match (photo_id, video_id) {
                (Some(photo), Some(video)) => Some(format!("photo:{photo};video:{video}")),
                (Some(photo), None) => Some(format!("photo:{photo}")),
                (None, Some(video)) => Some(format!("photo-video:{video}")),
                (None, None) => None,
            }
        }
        tl::enums::MessageMedia::Document(document) => document
            .document
            .as_ref()
            .and_then(document_id)
            .map(|id| format!("document:{id}")),
        _ => None,
    }
}

fn format_invoice_amount(amount: i64, currency: &str) -> String {
    let upper = currency.trim().to_ascii_uppercase();
    let sign = if amount < 0 { "-" } else { "" };
    let abs = amount.unsigned_abs();
    match upper.as_str() {
        "XTR" | "JPY" | "KRW" | "VND" | "CLP" | "ISK" | "UGX" | "PYG" | "RWF"
        | "BIF" | "DJF" | "GNF" | "KMF" | "MGA" | "VUV" | "XAF" | "XOF" | "XPF" => {
            format!("{amount}")
        }
        "BHD" | "IQD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => {
            format!("{sign}{}.{:03}", abs / 1000, abs % 1000)
        }
        _ => format!("{sign}{}.{:02}", abs / 100, abs % 100),
    }
}

fn normalize_todo_text_and_entities(
    raw: &str,
    raw_entities: &[tl::enums::MessageEntity],
) -> (String, Vec<crate::store::chats::Entity>) {
    let trimmed_start = raw.trim_start();
    let lead_utf16: i32 = raw[..raw.len() - trimmed_start.len()]
        .encode_utf16()
        .count() as i32;
    let trimmed = trimmed_start.trim_end();
    if trimmed.is_empty() {
        return (String::new(), Vec::new());
    }
    let clean = trimmed.replace(['\r', '\n'], " ");
    let max_utf16 = clean.encode_utf16().count() as i32;
    let entities = crate::chats::entities(raw_entities)
        .into_iter()
        .filter_map(|mut entity| {
            if entity.length <= 0 {
                return None;
            }
            let lead = i64::from(lead_utf16);
            let max = i64::from(max_utf16);
            let offset = i64::from(entity.offset);
            let length = i64::from(entity.length);
            let start = offset.saturating_sub(lead).clamp(0, max);
            let end = offset.saturating_add(length).saturating_sub(lead).clamp(0, max);
            if end <= start {
                return None;
            }
            entity.offset = start as i32;
            entity.length = (end - start) as i32;
            Some(entity)
        })
        .collect();
    (clean, entities)
}

fn describe_todo_media(todo: &tl::types::MessageMediaToDo) -> MediaInfo {
    let tl::enums::TodoList::List(list) = &todo.todo;
    let tl::enums::TextWithEntities::Entities(title) = &list.title;
    let completed_ids: std::collections::HashSet<i32> = todo
        .completions
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|tl::enums::TodoCompletion::Completion(c)| c.id)
        .collect();
    let (clean_title, title_entities) =
        normalize_todo_text_and_entities(&title.text, &title.entities);
    let mut lines = Vec::with_capacity(usize::from(!clean_title.is_empty()) + list.list.len());
    if !clean_title.is_empty() {
        if clean_title.starts_with(['☑', '☐', '\u{2060}']) {
            lines.push(format!("\u{2060}{clean_title}"));
        } else {
            lines.push(clean_title.clone());
        }
    }
    let mut items = Vec::with_capacity(list.list.len());
    for tl::enums::TodoItem::Item(item) in &list.list {
        let tl::enums::TextWithEntities::Entities(item_title) = &item.title;
        let (item_text, item_entities) =
            normalize_todo_text_and_entities(&item_title.text, &item_title.entities);
        if item_text.is_empty() {
            continue;
        }
        let completed = completed_ids.contains(&item.id);
        let mark = if completed { "☑" } else { "☐" };
        lines.push(format!("{mark} {item_text}"));
        items.push(crate::store::chats::TodoItemData {
            id: item.id,
            text: item_text,
            entities: item_entities,
            completed,
        });
    }
    MediaInfo {
        file_name: lines.join("\n"),
        todo: Some(crate::store::chats::TodoData {
            title: clean_title,
            title_entities,
            items,
        }),
        ..MediaInfo::plain("todo")
    }
}

pub(crate) fn describe_raw_media(media: &tl::enums::MessageMedia) -> MediaInfo {
    match media {
        tl::enums::MessageMedia::PaidMedia(paid) => MediaInfo {
            file_name: format!(
                "Платный контент · {} ⭐ ({} медиа)",
                paid.stars_amount,
                paid.extended_media.len()
            ),
            ..MediaInfo::plain("paid_media")
        },
        tl::enums::MessageMedia::Story(story) => MediaInfo {
            file_name: if story.via_mention {
                "Упоминание в истории"
            } else {
                "История"
            }
            .to_owned(),
            ..MediaInfo::plain("story")
        },
        tl::enums::MessageMedia::Giveaway(g) => {
            let prize = if let Some(desc) = g
                .prize_description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                desc.to_owned()
            } else if let Some(stars) = g.stars {
                format!("{stars} ⭐")
            } else if let Some(months) = g.months {
                format!("{months} мес. Premium")
            } else {
                "приз".to_owned()
            };
            MediaInfo {
                file_name: format!("Розыгрыш · {} × {prize}", g.quantity),
                ..MediaInfo::plain("giveaway")
            }
        }
        tl::enums::MessageMedia::GiveawayResults(gr) => MediaInfo {
            file_name: format!("Итоги розыгрыша · {} победителей", gr.winners_count),
            ..MediaInfo::plain("giveaway_results")
        },
        tl::enums::MessageMedia::ToDo(todo) => describe_todo_media(todo),
        tl::enums::MessageMedia::Game(g) => {
            let tl::enums::Game::Game(game) = &g.game;
            MediaInfo {
                file_name: game.title.clone(),
                ..MediaInfo::plain("game")
            }
        }
        tl::enums::MessageMedia::Invoice(inv) => {
            let formatted_amount = format_invoice_amount(inv.total_amount, &inv.currency);
            let title = inv.title.trim();
            let file_name = if title.is_empty() {
                format!("Счёт · {formatted_amount} {}", inv.currency)
            } else {
                format!("{title} · {formatted_amount} {}", inv.currency)
            };
            MediaInfo {
                file_name,
                ..MediaInfo::plain("invoice")
            }
        }
        tl::enums::MessageMedia::VideoStream(vs) => MediaInfo {
            file_name: if vs.rtmp_stream {
                "Прямая трансляция (RTMP)"
            } else {
                "Прямая трансляция"
            }
            .to_owned(),
            ..MediaInfo::plain("video_stream")
        },
        tl::enums::MessageMedia::Widget(_) => MediaInfo {
            file_name: "Виджет Telegram".to_owned(),
            ..MediaInfo::plain("widget")
        },
        tl::enums::MessageMedia::Unsupported => MediaInfo {
            file_name: "Неподдерживаемое вложение".to_owned(),
            ..MediaInfo::plain("unsupported")
        },
        tl::enums::MessageMedia::Empty | tl::enums::MessageMedia::WebPage(_) => {
            MediaInfo::plain("text")
        }
        _ => MediaInfo::plain("media"),
    }
}

/// Extensions a preserved original may keep from its sender-provided filename.
/// The MIME map in `document_preservation_ext` comes first; this list is the
/// fallback for documents whose MIME type is missing or generic. It is an
/// allowlist of media, documents and archives, so an unknown — or actively
/// dangerous — extension always collapses to "bin" (C-2).
const PRESERVABLE_EXTENSIONS: &[&str] = &[
    // Images.
    "jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif",
    // Video.
    "mp4", "m4v", "webm", "mkv", "mov", "avi", "flv", "3gp", "3g2", "mpg", "mpeg", "wmv", "ogv",
    // Audio.
    "mp3", "ogg", "oga", "opus", "m4a", "flac", "wav", "aac", "weba", "wma", "amr", "mid", "midi",
    // Documents.
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "rtf", "csv", "md", "epub", "odt",
    "ods", "odp", "json", "log", "yaml", "yml", "toml", "ini",
    // Archives.
    "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst", "lz4", "lzma", "cab",
    // Telegram animated sticker.
    "tgs",
];

fn ext_for_mime(mime: &str) -> Option<&'static str> {
    let normalized = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match normalized.as_str() {
        "image/jpeg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "video/mp4" => Some("mp4"),
        "video/webm" => Some("webm"),
        "video/quicktime" => Some("mov"),
        "video/x-matroska" => Some("mkv"),
        "video/x-msvideo" => Some("avi"),
        "video/x-flv" => Some("flv"),
        "video/3gpp" => Some("3gp"),
        "audio/mpeg" => Some("mp3"),
        "audio/ogg" | "application/ogg" => Some("ogg"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => Some("m4a"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/wav" | "audio/x-wav" | "audio/wave" => Some("wav"),
        "audio/aac" => Some("aac"),
        "audio/webm" => Some("weba"),
        "application/x-tgsticker" => Some("tgs"),
        _ => None,
    }
}

/// Extension for a preserved original document. Unlike `MediaInfo::file_ext`,
/// this is not a WebView-playability gate: QuickTime, FLAC and animated Lottie
/// files must keep their real format even when the UI can only show a preview.
pub(crate) fn document_preservation_ext(document: &tl::types::Document) -> String {
    if let Some(ext) = ext_for_mime(&document.mime_type) {
        return ext.to_owned();
    }

    document
        .attributes
        .iter()
        .find_map(|attribute| match attribute {
            tl::enums::DocumentAttribute::Filename(name) => {
                let basename = name.file_name.rsplit(['/', '\\']).next().unwrap_or_default();
                let (_, ext) = basename.rsplit_once('.')?;
                let ext = ext.trim();
                (1..=10).contains(&ext.len())
                    .then_some(ext)
                    .filter(|ext| ext.bytes().all(|byte| byte.is_ascii_alphanumeric()))
                    .map(str::to_ascii_lowercase)
                    // C-2: a sender-controlled filename must not turn a
                    // preserved "voice note" named note.exe into something
                    // Explorer executes, nor smuggle any format the allowlist
                    // does not know. Unknown extensions become "bin".
                    // "part" is not on the list either: it is reserved for
                    // in-flight download partials (C-3).
                    .filter(|ext| PRESERVABLE_EXTENSIONS.contains(&ext.as_str()))
            }
            _ => None,
        })
        .unwrap_or_else(|| "bin".to_owned())
}

/// Preservation extension for any `Media` (photos -> `"jpg"`, documents/stickers
/// via `document_preservation_ext`, otherwise `"bin"`).
pub(crate) fn media_preservation_ext(media: &Media) -> String {
    match media {
        Media::Photo(_) => "jpg".to_owned(),
        Media::Document(doc) => match &doc.raw.document {
            Some(tl::enums::Document::Document(document)) => document_preservation_ext(document),
            _ => "bin".to_owned(),
        },
        Media::Sticker(sticker) => match &sticker.document.raw.document {
            Some(tl::enums::Document::Document(document)) => document_preservation_ext(document),
            _ => "bin".to_owned(),
        },
        _ => "bin".to_owned(),
    }
}

/// Self-destructing ("view once" or timed) media, which is never stored.
pub fn is_ephemeral(media: &Media) -> bool {
    match media {
        Media::Photo(photo) => photo.raw.ttl_seconds.is_some(),
        Media::Document(document) => document.raw.ttl_seconds.is_some(),
        Media::Sticker(sticker) => sticker.document.raw.ttl_seconds.is_some(),
        _ => false,
    }
}

/// The profile photo of a peer, in its small variant.
pub fn avatar(peer: PeerRef, photo_id: i64) -> ImageSource {
    peer_avatar(peer, photo_id, false)
}

pub(crate) fn peer_avatar(peer: PeerRef, photo_id: i64, big: bool) -> ImageSource {
    let side = if big { 640 } else { 160 };
    ImageSource {
        location: Picture::Remote(tl::types::InputPeerPhotoFileLocation {
            big,
            peer: peer.into(),
            photo_id,
        }
        .into()),
        dc_id: None,
        refresh: None,
        expected_size: None,
        width: side,
        height: side,
        ext: "jpg",
    }
}

/// The still picture of a custom emoji: the emoji itself when it is a plain
/// image, its preview frame when it is animated.
pub fn custom_emoji(document: &tl::types::Document) -> Option<ImageSource> {
    let location = |thumb_size: String| -> tl::enums::InputFileLocation {
        tl::types::InputDocumentFileLocation {
            id: document.id,
            access_hash: document.access_hash,
            file_reference: document.file_reference.clone(),
            thumb_size,
        }
        .into()
    };
    if document.mime_type == "image/webp" {
        return Some(ImageSource {
            location: Picture::Remote(location(String::new())),
            dc_id: Some(document.dc_id),
            refresh: Some(ImageRefresh::CustomEmoji(document.id)),
            expected_size: usize::try_from(document.size).ok().filter(|&sz| sz > 0),
            width: 100,
            height: 100,
            ext: "webp",
        });
    }
    let (thumb_size, width, height, expected_size) = pick_thumb(document.thumbs.as_deref()?)?;
    Some(ImageSource {
        location: Picture::Remote(location(thumb_size)),
        dc_id: Some(document.dc_id),
        refresh: Some(ImageRefresh::CustomEmoji(document.id)),
        expected_size,
        width,
        height,
        // Preview frames of emoji are WebP whatever their size type says.
        ext: "webp",
    })
}

/// Telegram gift models are read through the same account-scoped cache as
/// their stills. Never pass arbitrary documents to the asset protocol.
pub(crate) fn gift_animation(document: &tl::types::Document) -> Option<ImageSource> {
    let size = usize::try_from(document.size).ok().filter(|&n| n > 0)?;
    let ext = match document.mime_type.as_str() {
        "application/x-tgsticker" if size <= 512 * 1024 => "tgs",
        "video/webm" if size <= 1024 * 1024 => "webm",
        _ => return None,
    };
    if document.id == 0 || document.dc_id <= 0 {
        return None;
    }
    Some(ImageSource {
        location: Picture::Remote(tl::types::InputDocumentFileLocation {
            id: document.id,
            access_hash: document.access_hash,
            file_reference: document.file_reference.clone(),
            thumb_size: String::new(),
        }.into()),
        dc_id: Some(document.dc_id),
        refresh: None,
        expected_size: Some(size),
        width: 512,
        height: 512,
        ext,
    })
}

/// Small originals eligible for a visible panel decoder lease. Static and
/// oversized documents keep their thumbnail; never expose arbitrary documents.
pub(crate) fn picker_animation(document: &tl::types::Document) -> Option<ImageSource> {
    let size = usize::try_from(document.size).ok().filter(|&n| n > 0)?;
    let ext = match document.mime_type.as_str() {
        "application/x-tgsticker" if size <= 512 * 1024 => "tgs",
        "video/webm" if size <= 1024 * 1024 => "webm",
        "video/mp4" if size <= 8 * 1024 * 1024 => "mp4",
        _ => return None,
    };
    let mut dimensions = (512, 512);
    for attribute in &document.attributes {
        match attribute {
            tl::enums::DocumentAttribute::ImageSize(v) => dimensions = (v.w, v.h),
            tl::enums::DocumentAttribute::Video(v) => {
                if !v.duration.is_finite() || !(0.0..=30.0).contains(&v.duration) { return None; }
                dimensions = (v.w, v.h);
            }
            _ => {}
        }
    }
    if document.id == 0 || document.dc_id <= 0 ||
        !(1..=1024).contains(&dimensions.0) || !(1..=1024).contains(&dimensions.1) { return None; }
    Some(ImageSource {
        location: Picture::Remote(tl::types::InputDocumentFileLocation {
            id: document.id, access_hash: document.access_hash,
            file_reference: document.file_reference.clone(), thumb_size: String::new(),
        }.into()),
        dc_id: Some(document.dc_id), refresh: None, expected_size: Some(size),
        width: dimensions.0, height: dimensions.1, ext,
    })
}

/// Static preview thumbnail for a sticker or saved GIF in the picker.
pub fn document_thumb(document: &tl::types::Document) -> Option<ImageSource> {
    let location = |thumb_size: String| -> tl::enums::InputFileLocation {
        tl::types::InputDocumentFileLocation {
            id: document.id,
            access_hash: document.access_hash,
            file_reference: document.file_reference.clone(),
            thumb_size,
        }
        .into()
    };
    if document.mime_type == "image/webp" {
        return Some(ImageSource {
            location: Picture::Remote(location(String::new())),
            dc_id: Some(document.dc_id),
            refresh: None,
            expected_size: usize::try_from(document.size).ok().filter(|&sz| sz > 0),
            width: 256,
            height: 256,
            ext: "webp",
        });
    }
    let (thumb_size, width, height, expected_size) = pick_thumb(document.thumbs.as_deref()?)?;
    Some(ImageSource {
        location: Picture::Remote(location(thumb_size)),
        dc_id: Some(document.dc_id),
        refresh: None,
        expected_size,
        width,
        height,
        ext: "jpg",
    })
}

/// Verify the file before serving it. Telegram often supplies an exact
/// thumbnail byte count, which also detects incomplete nonempty cache entries.
pub(crate) async fn cached_image_matches(path: &Path, source: &ImageSource) -> bool {
    tokio::fs::symlink_metadata(path).await.is_ok_and(|m| {
        m.is_file()
            && !crate::tg::is_link(&m)
            && m.len() > 0
            && source.expected_size.is_none_or(|size| m.len() == size as u64)
    })
}

pub(crate) fn is_file_reference_error(err: &UiError) -> bool {
    let code = err.code.as_str();
    matches!(code, "FILE_REFERENCE_EXPIRED" | "FILE_REFERENCE_INVALID" | "FILE_REFERENCE_EMPTY")
        || code.strip_prefix("FILE_REFERENCE_")
            .and_then(|rest| rest.strip_suffix("_EXPIRED"))
            .is_some_and(|index| !index.is_empty() && index.bytes().all(|b| b.is_ascii_digit()))
}

/// Runs a download and, only for an expired or invalid file reference,
/// refreshes its source and makes exactly one more attempt. Transport failures,
/// storage failures and every other RPC error are returned immediately.
pub(crate) async fn with_fresh_reference<S, T, D, R, DFut, RFut>(
    source: S,
    download: D,
    refresh: R,
) -> Result<T, UiError>
where
    S: Clone,
    D: Fn(S) -> DFut,
    R: FnOnce(S) -> RFut,
    DFut: std::future::Future<Output = Result<T, UiError>>,
    RFut: std::future::Future<Output = Result<Option<S>, UiError>>,
{
    match download(source.clone()).await {
        Ok(value) => Ok(value),
        Err(first) if is_file_reference_error(&first) => match refresh(source).await? {
            Some(fresh) => download(fresh).await,
            None => Err(first),
        },
        Err(err) => Err(err),
    }
}

async fn refresh_image_source(
    client: &Client,
    source: &ImageSource,
) -> Result<Option<ImageSource>, UiError> {
    let Some(refresh) = source.refresh.as_ref() else {
        return Ok(None);
    };
    match refresh {
        ImageRefresh::Message { message, allow_ephemeral } => {
            let Some(peer) = message.peer_ref().await.map_err(UiError::internal)? else {
                return Ok(None);
            };
            let Some(message) = client
                .get_messages_by_id(peer, &[message.id()])
                .await?
                .into_iter()
                .next()
                .flatten()
            else {
                return Ok(None);
            };
            // A refresh is only retried once, so the new source needs no retry payload.
            Ok(describe_with(&message, *allow_ephemeral).image)
        }
        ImageRefresh::CustomEmoji(id) => {
            let documents = client
                .invoke(&tl::functions::messages::GetCustomEmojiDocuments {
                    document_id: vec![*id],
                })
                .await?;
            Ok(documents.iter().find_map(|document| match document {
                tl::enums::Document::Document(document) if document.id == *id => {
                    custom_emoji(document)
                }
                _ => None,
            }))
        }
    }
}

async fn download_image(client: &Client, source: &ImageSource) -> Result<Vec<u8>, UiError> {
    const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
    let mut bytes = Vec::new();
    let expected_cap = source.size().map(|sz| sz.min(MAX_IMAGE_BYTES));
    let mut download = crate::download::SafeDownloadIter::new(client.clone(), source);
    while let Some(chunk) = download.next().await? {
        if bytes.len().saturating_add(chunk.len()) > MAX_IMAGE_BYTES {
            return Err(UiError::new("MEDIA_TOO_BIG", "image exceeds 32 MiB size limit"));
        }
        // Most thumbnails and avatars fit in one Telegram response.
        if bytes.is_empty() {
            bytes = chunk;
        } else {
            if let Some(cap) = expected_cap {
                if cap > bytes.capacity() {
                    bytes.reserve_exact(cap - bytes.len());
                }
            }
            bytes.extend_from_slice(&chunk);
        }
    }
    Ok(bytes)
}

/// Fetch policy with injectable I/O. The download result carries the source
/// used for that attempt, so validation never falls back to the stale size.
async fn fetch_with<S, D, R, DFut, RFut>(
    account: ImageAccount<'_>,
    source: S,
    path: &Path,
    lease: Option<crate::media_cache::Lease>,
    expected_size: impl Fn(&S) -> Option<usize>,
    download: D,
    refresh: R,
) -> Result<(), UiError>
where
    S: Clone,
    D: Fn(S) -> DFut,
    R: FnOnce(S) -> RFut,
    DFut: std::future::Future<Output = Result<Vec<u8>, UiError>>,
    RFut: std::future::Future<Output = Result<Option<S>, UiError>>,
{
    let (bytes, used_source) = crate::download::timed(
        "thumbnail",
        crate::download::THUMB_TIMEOUT,
        with_fresh_reference(
            source,
            move |source| {
                let download = download(source.clone());
                async move {
                    let bytes = download.await?;
                    Ok((bytes, source))
                }
            },
            refresh,
        ),
    )
    .await?;
    // Take the same guard used by forget_account *after* the RPC. A reply that
    // lost the race with logout must never recreate the old slot on disk.
    let slot_guard = account.tg.lock_slot_db(account.slot).await;
    account.check()?;
    let path = path.to_path_buf();
    let expected = expected_size(&used_source);
    tauri::async_runtime::spawn_blocking(move || {
        // A cancelled caller must not release these while the write is queued.
        let _guards = (lease, slot_guard);
        commit_image(&path, &bytes, expected)
    })
    .await
    .map_err(UiError::internal)??;
    account.check()
}

#[derive(Clone, Copy)]
struct ImageAccount<'a> {
    tg: &'a crate::tg::Telegram,
    slot: &'a str,
    generation: u64,
}

impl ImageAccount<'_> {
    fn check(self) -> Result<(), UiError> {
        ensure_account_current(self.tg, self.slot, self.generation)
    }
}

pub(crate) fn ensure_account_current(
    tg: &crate::tg::Telegram,
    slot: &str,
    generation: u64,
) -> Result<(), UiError> {
    if !tg.slot_is_current(slot, generation) || tg.security.is_slot_hidden_now(slot) {
        return Err(UiError::new("ACCOUNT_GONE", "the account is no longer available"));
    }
    Ok(())
}

/// A thumbnail download and its optional retry share one permit and deadline.
/// The per-account filesystem lock is acquired only after the network wait.
pub(crate) async fn fetch_for_account(
    tg: &crate::tg::Telegram,
    handles: &crate::tg::Handles,
    source: &ImageSource,
    path: &Path,
) -> Result<(), UiError> {
    fetch_for_account_guarded(tg, handles, source, path, None).await
}

pub(crate) async fn fetch_for_account_guarded(
    tg: &crate::tg::Telegram,
    handles: &crate::tg::Handles,
    source: &ImageSource,
    path: &Path,
    lease: Option<crate::media_cache::Lease>,
) -> Result<(), UiError> {
    let account = ImageAccount { tg, slot: &handles.slot, generation: handles.generation };
    let _permit = tg.thumb_downloads.acquire().await.map_err(UiError::internal)?;
    account.check()?;
    let download_client = handles.media_client().clone();
    let refresh_client = handles.client.clone();
    let original_ext = source.ext;
    fetch_with(
        account,
        source.clone(),
        path,
        lease,
        |source| source.expected_size,
        move |source| {
            let client = download_client.clone();
            async move { download_image(&client, &source).await }
        },
        move |source| {
            let client = refresh_client.clone();
            async move {
                let fresh = refresh_image_source(&client, &source).await?;
                // C-5: an edit that changed the media kind (photo→sticker/…)
                // leaves the caller's path on the OLD extension. Refuse the
                // retry rather than writing new-format bytes under the old
                // cache key; the next call builds a path from the fresh ext.
                Ok(fresh.filter(|fresh| fresh.ext == original_ext))
            }
        },
    )
    .await?;
    // Count successful writes from every producer, including profile artwork
    // and the sticker picker. Cache hits and failed downloads never reach here.
    crate::chats::maybe_trim_thumbnails(tg, handles, path);
    Ok(())
}

/// A per-attempt partial path. It keeps the conventional `.part` suffix (the
/// stale-part sweeper looks for it) but carries `pid.seq` so two concurrent
/// downloads of the same target never write/rename the same file (C-1).
pub(crate) fn unique_partial(path: &Path) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = path
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy()))
        .unwrap_or_default();
    path.with_file_name(format!("{stem}.{}.{seq}{ext}.part", std::process::id()))
}

/// Only these disposable per-account trees participate in trimming and
/// startup cleanup. Preserved attachments must never be included.
pub(crate) const THUMBNAIL_CACHES: [(&str, u64); 5] = [
    ("messages", 300 * 1024 * 1024),
    ("avatars", 50 * 1024 * 1024),
    ("emoji", 50 * 1024 * 1024),
    ("picker", 50 * 1024 * 1024),
    ("profile", 50 * 1024 * 1024),
];

/// C-1: removes `.part` files abandoned by a crashed session under the
/// per-account thumbnail cache trees. Only entries
/// older than `STALE_PART_AGE` are reclaimed: a fresher one may still be
/// downloading. Final cached files never end in `.part`, so they are never
/// touched. Links are skipped, never followed or deleted.
pub(crate) fn sweep_stale_partials(cache_media_root: &Path) {
    const STALE_PART_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);
    let now = std::time::SystemTime::now();
    use crate::media_cache::{open_directory, remove_checked};

    let Ok(Some(root)) = open_directory(cache_media_root, None) else {
        return;
    };
    let Ok(accounts) = std::fs::read_dir(&root.path) else {
        return;
    };
    for entry in accounts.filter_map(Result::ok) {
        let Ok(Some(account)) = open_directory(&entry.path(), Some(&root)) else {
            continue;
        };
        for (tree, _) in THUMBNAIL_CACHES {
            let Ok(Some(dir)) = open_directory(&account.path.join(tree), Some(&account)) else {
                continue;
            };
            let Ok(entries) = std::fs::read_dir(&dir.path) else {
                continue;
            };
            for entry in entries.filter_map(Result::ok) {
                let name = entry.file_name();
                if Path::new(&name).extension() != Some(std::ffi::OsStr::new("part")) {
                    continue;
                }
                let _ = remove_checked(&root, &account, &dir, &name, |meta| {
                    meta.modified()
                        .ok()
                        .and_then(|modified| now.duration_since(modified).ok())
                        .is_some_and(|age| age >= STALE_PART_AGE)
                });
            }
        }
    }
}

/// Validates and atomically installs a downloaded image. Every failure removes
/// the partial file; an older complete cache entry, if any, is left untouched.
pub(crate) fn commit_image(path: &Path, bytes: &[u8], expected_size: Option<usize>) -> Result<(), UiError> {
    use std::io::Write;

    if bytes.is_empty() {
        return Err(UiError::new("MEDIA_EMPTY", "the picture is not available"));
    }
    if let Some(expected) = expected_size {
        if bytes.len() != expected {
            return Err(UiError::new(
                "MEDIA_INCOMPLETE",
                format!("picture size mismatch: expected {expected} bytes, got {}", bytes.len()),
            ));
        }
    }
    // Reject symlinked target or local cache subdirectories (leaf + up to 2 cache-local
    // ancestors) without false-positiving on OS-level temp symlinks like macOS /var -> /private/var.
    let mut check = Some(path);
    for _ in 0..3 {
        let Some(cur) = check else {
            break;
        };
        if std::fs::symlink_metadata(cur)
            .map(|m| crate::tg::is_link(&m))
            .unwrap_or(false)
        {
            return Err(UiError::new(
                "MEDIA_PATH_INVALID",
                "refusing to write media cache through symlink path",
            ));
        }
        check = cur.parent();
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut partial = unique_partial(path);
    let mut file = {
        let mut opened = None;
        for _ in 0..8 {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&partial)
            {
                Ok(f) => {
                    opened = Some(f);
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    partial = unique_partial(path);
                }
                Err(e) => return Err(e.into()),
            }
        }
        opened.ok_or_else(|| std::io::Error::new(std::io::ErrorKind::AlreadyExists, "partial collision"))?
    };
    let written = file.write_all(bytes);
    drop(file);
    let result = (|| {
        written?;
        // Re-verify leaf + cache-local ancestors right before rename to close TOCTOU window.
        let mut recheck = Some(path);
        for _ in 0..3 {
            let Some(cur) = recheck else {
                break;
            };
            if std::fs::symlink_metadata(cur)
                .map(|m| crate::tg::is_link(&m))
                .unwrap_or(false)
            {
                return Err(UiError::new(
                    "MEDIA_PATH_INVALID",
                    "refusing to write media cache through symlink path",
                ));
            }
            recheck = cur.parent();
        }
        std::fs::rename(&partial, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    result
}

pub(crate) fn photo_image(
    media: &tl::types::MessageMediaPhoto,
) -> Option<ImageSource> {
    // describe_with owns the TTL policy; rejecting it here again would also
    // block callers whose save_ttl opt-in explicitly lifted that gate.
    let Some(tl::enums::Photo::Photo(photo)) = &media.photo else {
        return None;
    };
    photo_source(photo, MAX_THUMB_SIDE)
}

pub(crate) fn photo_source(photo: &tl::types::Photo, max_side: i32) -> Option<ImageSource> {
    let (thumb_size, width, height, expected_size) = pick_thumb_up_to(&photo.sizes, max_side)?;
    Some(ImageSource {
        location: Picture::Remote(tl::types::InputPhotoFileLocation {
            id: photo.id,
            access_hash: photo.access_hash,
            file_reference: photo.file_reference.clone(),
            thumb_size,
        }
        .into()),
        dc_id: Some(photo.dc_id),
        refresh: None,
        expected_size,
        width,
        height,
        ext: "jpg",
    })
}

pub(crate) fn document_info_with(
    media: &tl::types::MessageMediaDocument,
    allow_ephemeral: bool,
) -> MediaInfo {
    let Some(tl::enums::Document::Document(document)) = &media.document else {
        return MediaInfo::plain("document");
    };

    let mut is_sticker = false;
    let mut is_animation = false;
    let mut is_voice = false;
    let mut is_round = false;
    let mut image_size = None;
    let mut file_name = String::new();
    let mut duration = 0;
    let mut video_size: Option<(i32, i32)> = None;
    for attribute in &document.attributes {
        use tl::enums::DocumentAttribute as A;
        match attribute {
            A::Sticker(_) => is_sticker = true,
            A::Animated => is_animation = true,
            A::Audio(audio) => {
                is_voice = audio.voice;
                duration = audio.duration;
            }
            A::Video(video) => {
                is_round = video.round_message;
                duration = video.duration.round() as i32;
                if video.w > 0 && video.h > 0 {
                    video_size = Some((video.w, video.h));
                }
            }
            A::ImageSize(size) => image_size = Some((size.w, size.h)),
            A::Filename(name) => file_name = name.file_name.clone(),
            _ => {}
        }
    }

    let mime_norm = document
        .mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mime = mime_norm.as_str();
    let kind = if is_sticker {
        "sticker"
    } else if is_round {
        "round"
    } else if mime.starts_with("video/") {
        if is_animation { "gif" } else { "video" }
    } else if is_voice {
        "voice"
    } else if mime.starts_with("audio/") {
        "audio"
    } else {
        "document"
    };

    let location = |thumb_size: String| -> tl::enums::InputFileLocation {
        tl::types::InputDocumentFileLocation {
            id: document.id,
            access_hash: document.access_hash,
            file_reference: document.file_reference.clone(),
            thumb_size,
        }
        .into()
    };
    let gated = media.ttl_seconds.is_some() && !allow_ephemeral;
    let image = if gated {
        None
    } else if is_sticker && mime == "image/webp" {
        // A static sticker is itself a small image: show the real thing.
        let (width, height) = image_size.unwrap_or((STICKER_SIDE, STICKER_SIDE));
        Some(ImageSource {
            location: Picture::Remote(location(String::new())),
            dc_id: Some(document.dc_id),
            refresh: None,
            expected_size: usize::try_from(document.size).ok().filter(|&sz| sz > 0),
            width,
            height,
            ext: "webp",
        })
    } else {
        // Videos, animated stickers and files show their preview frame.
        document
            .thumbs
            .as_deref()
            .and_then(pick_thumb)
            .map(|(thumb_size, thumb_w, thumb_h, expected_size)| {
                let (width, height) = video_size.unwrap_or((thumb_w, thumb_h));
                ImageSource {
                    location: Picture::Remote(location(thumb_size)),
                    dc_id: Some(document.dc_id),
                    refresh: None,
                    expected_size,
                    width,
                    height,
                    ext: "jpg",
                }
            })
    };

    // Formats the WebView can play. Anything else stays a plain file row.
    let file_ext = match (kind, mime) {
        _ if gated => None,
        ("video" | "gif" | "round", "video/mp4" | "video/m4v" | "video/x-m4v") => Some("mp4"),
        ("video" | "gif", "video/quicktime") => Some("mov"),
        ("video" | "gif", "video/x-matroska") => Some("mkv"),
        ("video" | "gif", "video/webm") => Some("webm"),
        // Video stickers loop like GIFs; animated (Lottie) ones stay a frame.
        ("sticker", "video/webm") => Some("webm"),
        ("voice" | "audio", "audio/ogg" | "application/ogg") => Some("ogg"),
        ("audio", "audio/mpeg") => Some("mp3"),
        ("audio", "audio/mp4" | "audio/x-m4a") => Some("m4a"),
        _ => None,
    };

    MediaInfo {
        kind,
        file_ext,
        image,
        file_name,
        file_size: document.size,
        duration,
        todo: None,
    }
}

/// Picks the largest thumbnail that still fits `MAX_THUMB_SIDE`, or the
/// smallest one when all are bigger. Returns its type and dimensions.
fn pick_thumb(sizes: &[tl::enums::PhotoSize]) -> Option<(String, i32, i32, Option<usize>)> {
    pick_thumb_up_to(sizes, MAX_THUMB_SIDE)
}

fn pick_thumb_up_to(sizes: &[tl::enums::PhotoSize], max_side: i32) -> Option<(String, i32, i32, Option<usize>)> {
    let downloadable = sizes.iter().filter_map(|size| match size {
        tl::enums::PhotoSize::Size(s) => Some((
            s.r#type.clone(),
            s.w,
            s.h,
            usize::try_from(s.size).ok().filter(|&sz| sz > 0),
        )),
        tl::enums::PhotoSize::Progressive(s) => Some((
            s.r#type.clone(),
            s.w,
            s.h,
            s.sizes
                .iter()
                .max()
                .and_then(|size| usize::try_from(*size).ok())
                .filter(|&sz| sz > 0),
        )),
        _ => None,
    });
    type Candidate = (String, i32, i32, Option<usize>);
    let (mut fitting, mut smallest): (Option<Candidate>, Option<Candidate>) = (None, None);
    for candidate in downloadable {
        let side = candidate.1.max(candidate.2);
        if side <= max_side && fitting.as_ref().is_none_or(|f| side > f.1.max(f.2)) {
            fitting = Some(candidate.clone());
        }
        if smallest.as_ref().is_none_or(|s| side < s.1.max(s.2)) {
            smallest = Some(candidate);
        }
    }
    fitting.or(smallest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_photo_preview_and_spoiler_use_telegram_media_fields() {
        let photo: tl::enums::Photo = tl::types::Photo {
            has_stickers: false, id: 10, access_hash: 20, file_reference: vec![1, 2, 3],
            date: 30, sizes: vec![size("m", 320, 240)], video_sizes: None, dc_id: 4,
        }.into();
        let action = tl::enums::MessageAction::ChatEditPhoto(tl::types::MessageActionChatEditPhoto { photo: photo.clone() });
        let info = service_media(&action);
        assert_eq!(info.kind, "service");
        let image = info.image.unwrap();
        assert_eq!((image.width, image.height), (320, 240));
        assert!(service_media(&tl::enums::MessageAction::ChatDeletePhoto).image.is_none());
        let mut media = tl::types::MessageMediaPhoto {
            spoiler: true, live_photo: false, photo: Some(photo), ttl_seconds: None, video: None,
        };
        let photo_media: tl::enums::MessageMedia = media.clone().into();
        assert!(media_spoiler(Some(&photo_media)));
        assert_eq!(stable_media_identity(Some(&photo_media)).as_deref(), Some("photo:10"));
        media.spoiler = false;
        assert!(!media_spoiler(Some(&media.into())));
        assert!(!media_spoiler(None));
        let document = tl::types::MessageMediaDocument {
            nopremium: false, spoiler: true, video: true, round: false, voice: false,
            document: Some(tl::types::DocumentEmpty { id: 41 }.into()), alt_documents: None,
            ttl_seconds: None, video_cover: None, video_timestamp: None,
        };
        let document_media: tl::enums::MessageMedia = document.into();
        assert!(media_spoiler(Some(&document_media)));
        assert_eq!(stable_media_identity(Some(&document_media)), None);
    }

    #[test]
    fn stable_media_identity_ignores_empty_variants() {
        let empty_photo: tl::enums::MessageMedia = tl::types::MessageMediaPhoto {
            spoiler: false,
            live_photo: false,
            photo: Some(tl::types::PhotoEmpty { id: 0 }.into()),
            ttl_seconds: None,
            video: Some(tl::types::DocumentEmpty { id: 0 }.into()),
        }
        .into();
        assert_eq!(stable_media_identity(Some(&empty_photo)), None);

        let empty_doc: tl::enums::MessageMedia = tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: false,
            round: false,
            voice: false,
            document: Some(tl::types::DocumentEmpty { id: 0 }.into()),
            alt_documents: None,
            ttl_seconds: None,
            video_cover: None,
            video_timestamp: None,
        }
        .into();
        assert_eq!(stable_media_identity(Some(&empty_doc)), None);

        let real_photo: tl::enums::MessageMedia = tl::types::MessageMediaPhoto {
            spoiler: false,
            live_photo: false,
            photo: Some(
                tl::types::Photo {
                    has_stickers: false,
                    id: 77,
                    access_hash: 1,
                    file_reference: vec![],
                    date: 1,
                    sizes: vec![],
                    video_sizes: None,
                    dc_id: 2,
                }
                .into(),
            ),
            ttl_seconds: None,
            video: Some(raw_document("video/mp4", "live.mp4").into()),
        }
        .into();
        assert_eq!(
            stable_media_identity(Some(&real_photo)).as_deref(),
            Some("photo:77;video:10")
        );

        let real_doc: tl::enums::MessageMedia = tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: false,
            round: false,
            voice: false,
            document: Some(raw_document("application/pdf", "doc.pdf").into()),
            alt_documents: None,
            ttl_seconds: None,
            video_cover: None,
            video_timestamp: None,
        }
        .into();
        assert_eq!(
            stable_media_identity(Some(&real_doc)).as_deref(),
            Some("document:10")
        );
    }

    #[test]
    fn compact_storage_keeps_plain_messages_free_of_inline_refresh_payloads() {
        let bytes = std::mem::size_of::<ImageRefresh>();
        eprintln!("ImageRefresh={bytes}, ImageSource={}, MediaInfo={}",
            std::mem::size_of::<ImageSource>(), std::mem::size_of::<MediaInfo>());
        assert!(bytes <= 4 * std::mem::size_of::<u64>(), "refresh metadata: {bytes} bytes");
    }

    fn size(kind: &str, w: i32, h: i32) -> tl::enums::PhotoSize {
        tl::types::PhotoSize {
            r#type: kind.to_owned(),
            w,
            h,
            size: w * h / 10,
        }
        .into()
    }

    #[test]
    fn picks_the_largest_thumbnail_that_fits() {
        let stripped: tl::enums::PhotoSize = tl::types::PhotoStrippedSize {
            r#type: "i".to_owned(),
            bytes: vec![1, 2, 3],
        }
        .into();
        let sizes = [
            stripped.clone(),
            size("m", 320, 240),
            size("x", 800, 600),
            size("y", 1280, 960),
        ];
        assert_eq!(pick_thumb(&sizes), Some(("x".to_owned(), 800, 600, Some(48_000))));

        // Nothing fits: take the smallest rather than the multi-megabyte one.
        let big = [size("y", 1280, 960), size("w", 2560, 1920)];
        assert_eq!(pick_thumb(&big), Some(("y".to_owned(), 1280, 960, Some(122_880))));

        // Inline-only previews cannot be requested from the server.
        assert_eq!(pick_thumb(&[stripped]), None);
    }

    fn raw_document(mime: &str, name: &str) -> tl::types::Document {
        tl::types::Document {
            id: 10,
            access_hash: 20,
            file_reference: vec![1, 2, 3],
            date: 30,
            mime_type: mime.to_owned(),
            size: 100,
            thumbs: None,
            video_thumbs: None,
            dc_id: 4,
            attributes: vec![tl::types::DocumentAttributeFilename {
                file_name: name.to_owned(),
            }
            .into()],
        }
    }

    #[test]
    fn preservation_extensions_come_from_document_metadata() {
        // These formats are deliberately not WebView-playable. Their preserved
        // originals still need the real extension rather than a kind-based mp3/mp4/webp.
        for (mime, name, expected) in [
            ("video/quicktime", "clip.mov", "mov"),
            ("audio/flac", "track.flac", "flac"),
            ("application/x-tgsticker", "animated.tgs", "tgs"),
            ("application/octet-stream", "compressed.zst", "zst"),
        ] {
            let document = raw_document(mime, name);
            assert_eq!(document_preservation_ext(&document), expected, "MIME {mime}");
        }
    }

    #[test]
    fn video_extensions_and_portrait_video_size_are_normalized() {
        for (mime, name, expected_ext) in [
            ("video/mp4", "clip.mp4", Some("mp4")),
            ("VIDEO/MP4; codecs=\"avc1\"", "clip.mp4", Some("mp4")),
            ("video/quicktime", "clip.mov", Some("mov")),
            ("video/x-matroska", "clip.mkv", Some("mkv")),
        ] {
            let mut document = raw_document(mime, name);
            document.thumbs = Some(vec![size("m", 320, 180)]);
            document.attributes.push(tl::enums::DocumentAttribute::Video(
                tl::types::DocumentAttributeVideo {
                    round_message: false,
                    supports_streaming: true,
                    nosound: false,
                    preload_prefix_size: None,
                    duration: 5.0,
                    w: 1080,
                    h: 1920,
                    video_start_ts: None,
                    video_codec: None,
                },
            ));
            let media = tl::types::MessageMediaDocument {
                nopremium: false,
                spoiler: false,
                video: true,
                round: false,
                voice: false,
                document: Some(tl::enums::Document::Document(document)),
                alt_documents: None,
                ttl_seconds: None,
                video_cover: None,
                video_timestamp: None,
            };
            let info = document_info_with(&media, false);
            assert_eq!(info.kind, "video");
            assert_eq!(info.file_ext, expected_ext, "MIME {mime}");
            let img = info.image.expect("video preview");
            assert_eq!((img.width, img.height), (1080, 1920), "video dims override thumb");
        }
    }

    #[test]
    fn partial_paths_are_unique_and_keep_the_part_suffix() {
        let a = unique_partial(Path::new("7/9.jpg"));
        let b = unique_partial(Path::new("7/9.jpg"));
        assert_ne!(a, b, "two attempts must not share a partial file");
        assert!(a.to_string_lossy().ends_with(".part"), "sweepers look for *.part");
        assert_eq!(a.parent(), Some(Path::new("7")));
        assert!(a.file_name().unwrap().to_string_lossy().starts_with("9."));
    }

    #[test]
    fn stale_partials_are_swept_without_touching_fresh_or_final_files() {
        // C-1: a crashed session leaves `*.part` files in the per-account
        // picture caches. Only ones past the stale age are reclaimed; a
        // download still running (fresh mtime) and every final file survive.
        let root = std::env::temp_dir().join(format!(
            "project_alpha-media-sweep-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("123").join("messages");
        std::fs::create_dir_all(&dir).unwrap();
        let stale = dir.join("1_2.4242.7.jpg.part");
        let fresh = dir.join("1_3.4242.8.jpg.part");
        let final_file = dir.join("1_4.jpg");
        for path in [&stale, &fresh, &final_file] {
            std::fs::write(path, b"x").unwrap();
        }
        let ancient = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60);
        let touch = |path: &Path| {
            std::fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(ancient)
                .unwrap();
        };
        touch(&stale);

        // The other picture trees are reached too.
        let avatars = root.join("123").join("avatars");
        std::fs::create_dir_all(&avatars).unwrap();
        let stale_avatar = avatars.join("9_9.4242.9.jpg.part");
        std::fs::write(&stale_avatar, b"x").unwrap();
        touch(&stale_avatar);
        let profile = root.join("123").join("profile");
        std::fs::create_dir_all(&profile).unwrap();
        let stale_art = profile.join("99_80x80.4242.9.webp.part");
        let fresh_art = profile.join("99_80x80.4242.10.webp.part");
        let final_art = profile.join("99_80x80.webp");
        for path in [&stale_art, &fresh_art, &final_art] {
            std::fs::write(path, b"art").unwrap();
        }
        touch(&stale_art);
        touch(&final_art);
        // A directory is not a file and must be left alone.
        let part_dir = dir.join("nested.part");
        std::fs::create_dir_all(&part_dir).unwrap();

        sweep_stale_partials(&root);

        assert!(!stale.exists(), "an abandoned partial is reclaimed");
        assert!(!stale_avatar.exists());
        assert!(!stale_art.exists(), "abandoned profile artwork must be reclaimed");
        assert!(fresh_art.is_file() && final_art.is_file());
        assert!(fresh.exists(), "a fresh partial may still be downloading");
        assert!(final_file.exists(), "final cached pictures are never touched");
        assert!(part_dir.exists(), "a directory is not a partial file");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn executable_filenames_are_not_preserved_as_executables() {
        // C-2: a sender-controlled filename must not turn a preserved note
        // into something Explorer will execute on double-click.
        for name in ["note.exe", "script.bat", "tool.cmd", "screen.scr", "payload.com", "install.msi"] {
            let document = raw_document("application/octet-stream", name);
            assert_eq!(document_preservation_ext(&document), "bin", "{name}");
        }
        // C-2 completeness + C-3: more executable shapes, and ".part" is
        // reserved for download partials (a final .part would be swept).
        for name in ["app.hta", "shortcut.lnk", "link.url", "run.jar", "x.cpl", "y.reg", "z.part", "m.docm"] {
            let document = raw_document("application/octet-stream", name);
            assert_eq!(document_preservation_ext(&document), "bin", "{name}");
        }
    }

    #[test]
    fn filename_fallback_keeps_only_allowlisted_extensions() {
        // C-2: the filename fallback is an allowlist, not a denylist. Safe
        // media, documents and archives keep their real format; anything the
        // list does not know becomes "bin".
        for (name, expected) in [
            ("note.exe", "bin"),
            ("photo.jpg", "jpg"),
            ("archive.zip", "zip"),
            ("unknown.xyz", "bin"),
            ("compressed.zst", "zst"),
            ("clip.mp4", "mp4"),
            ("report.pdf", "pdf"),
            ("audio.flac", "flac"),
            ("sticker.tgs", "tgs"),
        ] {
            let document = raw_document("application/octet-stream", name);
            assert_eq!(document_preservation_ext(&document), expected, "{name}");
        }
        // The MIME map stays authoritative even when the filename disagrees.
        let document = raw_document("image/jpeg", "note.exe");
        assert_eq!(document_preservation_ext(&document), "jpg");
    }

    fn expired_reference() -> UiError {
        grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 400,
            name: "FILE_REFERENCE_EXPIRED".to_owned(),
            value: None,
            caused_by: None,
        })
        .into()
    }

    #[tokio::test]
    async fn expired_file_reference_is_refreshed_and_retried_once() {
        let attempts = std::cell::Cell::new(0);
        let refreshes = std::cell::Cell::new(0);
        let bytes = with_fresh_reference(
            "stale",
            |source| {
                attempts.set(attempts.get() + 1);
                std::future::ready(if source == "stale" {
                    Err(expired_reference())
                } else {
                    Ok(b"fresh bytes".to_vec())
                })
            },
            |source| {
                assert_eq!(source, "stale");
                refreshes.set(refreshes.get() + 1);
                std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh")))
            },
        )
        .await
        .unwrap();
        assert_eq!(bytes, b"fresh bytes");
        assert_eq!(attempts.get(), 2);
        assert_eq!(refreshes.get(), 1);
    }

    #[tokio::test]
    async fn unavailable_or_indexed_file_reference_is_refreshed_once() {
        for code in ["FILE_REFERENCE_EMPTY", "FILE_REFERENCE_0_EXPIRED"] {
            let attempts = std::cell::Cell::new(0);
            let bytes = with_fresh_reference(
                false,
                |refreshed| {
                    attempts.set(attempts.get() + 1);
                    std::future::ready(if refreshed {
                        Ok(b"fresh")
                    } else {
                        Err(UiError::new(code, "missing or expired file reference"))
                    })
                },
                |_| std::future::ready(Ok(Some(true))),
            )
            .await
            .unwrap();
            assert_eq!(bytes, b"fresh");
            assert_eq!(attempts.get(), 2);
        }
    }

    #[tokio::test]
    async fn arbitrary_download_errors_are_not_retried() {
        let attempts = std::cell::Cell::new(0);
        let err = with_fresh_reference(
            "stale",
            |_: &str| {
                attempts.set(attempts.get() + 1);
                std::future::ready(Err::<Vec<u8>, UiError>(UiError::new("NETWORK", "offline")))
            },
            |_| std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh"))),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "NETWORK");
        assert_eq!(attempts.get(), 1);
    }

    #[tokio::test]
    async fn a_second_expired_file_reference_is_not_retried_again() {
        let attempts = std::cell::Cell::new(0);
        let refreshes = std::cell::Cell::new(0);
        let err = with_fresh_reference(
            "stale",
            |_: &str| {
                attempts.set(attempts.get() + 1);
                std::future::ready(Err::<Vec<u8>, UiError>(expired_reference()))
            },
            |_| {
                refreshes.set(refreshes.get() + 1);
                std::future::ready(Ok::<Option<&str>, UiError>(Some("fresh")))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "FILE_REFERENCE_EXPIRED");
        assert_eq!(attempts.get(), 2);
        assert_eq!(refreshes.get(), 1);
    }

    fn temp_image_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-media-fetch-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn delayed_thumbnail_cannot_resurrect_slot_or_replace_new_login_file() {
        let dir = temp_image_dir("slot-erase");
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let slot = "88";
        let path = tg.cache_dir_for(slot).join("picker").join("123.webp");
        for reconnect in [false, true] {
            let account = ImageAccount { tg: &tg, slot, generation: tg.lifecycle_gen(slot) };
            let guard = tg.lock_slot_db(slot).await;
            let publication = fetch_with(
                account,
                (),
                &path,
                None,
                |_| Some(3),
                |_| std::future::ready(Ok(b"old".to_vec())),
                |_| std::future::ready(Ok(None)),
            );
            tokio::pin!(publication);
            // Poll once while the slot is busy so the write is genuinely queued.
            tokio::select! {
                biased;
                result = &mut publication => panic!("an erased slot is still locked: {result:?}"),
                _ = std::future::ready(()) => {}
            }
            tg.bump_lifecycle(slot);
            if reconnect {
                commit_image(&path, b"new", Some(3)).unwrap();
            }
            drop(guard);
            assert_eq!(publication.await.unwrap_err().code, "ACCOUNT_GONE");
            if reconnect {
                assert_eq!(std::fs::read(&path).unwrap(), b"new");
            } else {
                assert!(!tg.cache_dir_for(slot).exists());
            }
        }
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn thumbnail_cache_rejects_empty_short_and_oversized_entries() {
        let dir = temp_image_dir("thumb-hit");
        let path = dir.join("photo.webp");
        let mut doc = raw_document("image/webp", "poster.webp");
        doc.size = 4;
        let mut source = document_thumb(&doc).unwrap();
        assert!(!cached_image_matches(&path, &source).await);
        for len in [0, 1, 3, 4, 5] {
            std::fs::write(&path, vec![1; len]).unwrap();
            assert_eq!(cached_image_matches(&path, &source).await, len == 4);
        }
        source.expected_size = None;
        assert!(cached_image_matches(&path, &source).await);
        std::fs::write(&path, []).unwrap();
        assert!(!cached_image_matches(&path, &source).await);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn refreshed_source_size_validates_the_retry() {
        #[derive(Clone)]
        struct SizedSource {
            pub(crate) expected_size: Option<usize>,
            fresh: bool,
        }

        let dir = temp_image_dir("fresh-size");
        let tg = crate::tg::Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let path = tg.cache_dir_for("77").join("photo.jpg");
        fetch_with(
            ImageAccount { tg: &tg, slot: "77", generation: tg.lifecycle_gen("77") },
            SizedSource {
                expected_size: Some(4),
                fresh: false,
            },
            &path,
            None,
            |source| source.expected_size,
            |source| {
                std::future::ready(if source.fresh {
                    Ok(b"fresh bytes".to_vec())
                } else {
                    Err(expired_reference())
                })
            },
            |_| {
                std::future::ready(Ok::<Option<SizedSource>, UiError>(Some(SizedSource {
                    expected_size: Some(11),
                    fresh: true,
                })))
            },
        )
        .await
        .expect("the retry is validated against its own fresh source");

        assert_eq!(std::fs::read(&path).unwrap(), b"fresh bytes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn short_known_size_download_is_rejected_without_a_cache_hit() {
        let dir = temp_image_dir("short");
        let path = dir.join("photo.jpg");
        let err = commit_image(&path, b"short", Some(12)).unwrap_err();
        assert_eq!(err.code, "MEDIA_INCOMPLETE");
        assert!(!path.exists(), "a short response must not become a cache hit");
        assert_eq!(partial_count(&dir), 0, "a failed response must not leave a partial file");
    }

    #[test]
    fn existing_image_is_replaced_without_leaving_a_partial() {
        let dir = temp_image_dir("replace");
        let path = dir.join("photo.jpg");
        std::fs::write(&path, b"old").unwrap();
        commit_image(&path, b"fresh", Some(5)).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"fresh");
        assert_eq!(partial_count(&dir), 0);
    }

    #[test]
    fn rename_failure_removes_the_partial_image() {
        let dir = temp_image_dir("rename");
        let path = dir.join("photo.jpg");
        std::fs::create_dir(&path).unwrap(); // Renaming a file over a directory fails.

        commit_image(&path, b"exact", Some(5)).unwrap_err();
        assert_eq!(partial_count(&dir), 0);
    }

    fn partial_count(dir: &Path) -> usize {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "part"))
            .count()
    }

    #[test]
    fn exact_known_size_download_is_committed_atomically() {
        let dir = temp_image_dir("exact");
        let path = dir.join("photo.jpg");
        commit_image(&path, b"exact", Some(5)).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"exact");
        assert!(!path.with_extension("part").exists());
    }

    #[test]
    fn ttl_photo_source_exists_once_caller_allows_it() {
        let media = tl::types::MessageMediaPhoto {
            spoiler: false,
            live_photo: false,
            photo: Some(
                tl::types::Photo {
                    has_stickers: false,
                    id: 10,
                    access_hash: 20,
                    file_reference: vec![1, 2, 3],
                    date: 30,
                    sizes: vec![size("m", 320, 240)],
                    video_sizes: None,
                    dc_id: 4,
                }
                .into(),
            ),
            ttl_seconds: Some(60),
            video: None,
        };

        // The caller has already applied save_ttl; this low-level constructor
        // must not reject the photo a second time and lose the download.
        let source = photo_image(&media).expect("TTL photo source after the caller allowed it");
        assert_eq!((source.width, source.height, source.ext), (320, 240, "jpg"));
        assert_eq!(source.expected_size, Some(7_680));
    }

    #[test]
    fn describe_raw_media_covers_all_ten_special_variants() {
        let paid = describe_raw_media(&tl::enums::MessageMedia::PaidMedia(
            tl::types::MessageMediaPaidMedia {
                stars_amount: 25,
                extended_media: vec![],
            },
        ));
        assert_eq!(paid.kind, "paid_media");
        assert!(paid.file_name.contains("25 ⭐"));

        let story = describe_raw_media(&tl::enums::MessageMedia::Story(
            Box::new(tl::types::MessageMediaStory {
                via_mention: true,
                peer: tl::types::PeerUser { user_id: 1 }.into(),
                id: 1,
                story: None,
            }),
        ));
        assert_eq!(story.kind, "story");
        assert_eq!(story.file_name, "Упоминание в истории");

        let giveaway = describe_raw_media(&tl::enums::MessageMedia::Giveaway(
            tl::types::MessageMediaGiveaway {
                only_new_subscribers: false,
                winners_are_visible: true,
                channels: vec![1],
                countries_iso2: None,
                prize_description: Some("Premium".into()),
                quantity: 3,
                months: Some(6),
                stars: None,
                until_date: 1_700_000_000,
            },
        ));
        assert_eq!(giveaway.kind, "giveaway");
        assert!(giveaway.file_name.contains("3") && giveaway.file_name.contains("Premium"));

        let results = describe_raw_media(&tl::enums::MessageMedia::GiveawayResults(
            tl::types::MessageMediaGiveawayResults {
                only_new_subscribers: false,
                refunded: false,
                channel_id: 1,
                additional_peers_count: None,
                launch_msg_id: 1,
                winners_count: 5,
                unclaimed_count: 0,
                winners: vec![1],
                months: None,
                stars: None,
                prize_description: None,
                until_date: 1_700_000_000,
            },
        ));
        assert_eq!(results.kind, "giveaway_results");
        assert!(results.file_name.contains("5 победителей"));

        let todo = describe_raw_media(&tl::enums::MessageMedia::ToDo(
            tl::types::MessageMediaToDo {
                todo: tl::types::TodoList {
                    others_can_append: false,
                    others_can_complete: true,
                    title: tl::types::TextWithEntities {
                        text: "Список".into(),
                        entities: vec![],
                    }
                    .into(),
                    list: vec![
                        tl::types::TodoItem {
                            id: 1,
                            title: tl::types::TextWithEntities {
                                text: "First".into(),
                                entities: vec![],
                            }
                            .into(),
                        }
                        .into(),
                        tl::types::TodoItem {
                            id: 2,
                            title: tl::types::TextWithEntities {
                                text: "Second".into(),
                                entities: vec![],
                            }
                            .into(),
                        }
                        .into(),
                    ],
                }
                .into(),
                completions: Some(vec![tl::types::TodoCompletion {
                    id: 1,
                    completed_by: tl::types::PeerUser { user_id: 7 }.into(),
                    date: 100,
                }
                .into()]),
            },
        ));
        assert_eq!(todo.kind, "todo");
        assert_eq!(todo.file_name, "Список\n☑ First\n☐ Second");

        let game = describe_raw_media(&tl::enums::MessageMedia::Game(
            tl::types::MessageMediaGame {
                game: tl::types::Game {
                    id: 1,
                    access_hash: 2,
                    short_name: "g".into(),
                    title: "Chess".into(),
                    description: String::new(),
                    photo: tl::enums::Photo::Empty(tl::types::PhotoEmpty { id: 0 }),
                    document: None,
                }
                .into(),
            },
        ));
        assert_eq!(game.kind, "game");
        assert_eq!(game.file_name, "Chess");

        let invoice = describe_raw_media(&tl::enums::MessageMedia::Invoice(
            Box::new(tl::types::MessageMediaInvoice {
                shipping_address_requested: false,
                test: false,
                title: "Order".into(),
                description: String::new(),
                photo: None,
                receipt_msg_id: None,
                currency: "USD".into(),
                total_amount: 500,
                start_param: String::new(),
                extended_media: None,
            }),
        ));
        assert_eq!(invoice.kind, "invoice");
        assert_eq!(invoice.file_name, "Order · 5.00 USD");

        let xtr_invoice = describe_raw_media(&tl::enums::MessageMedia::Invoice(
            Box::new(tl::types::MessageMediaInvoice {
                shipping_address_requested: false,
                test: false,
                title: "Stars".into(),
                description: String::new(),
                photo: None,
                receipt_msg_id: None,
                currency: "XTR".into(),
                total_amount: 100,
                start_param: String::new(),
                extended_media: None,
            }),
        ));
        assert_eq!(xtr_invoice.file_name, "Stars · 100 XTR");

        let empty_title_invoice = describe_raw_media(&tl::enums::MessageMedia::Invoice(
            Box::new(tl::types::MessageMediaInvoice {
                shipping_address_requested: false,
                test: false,
                title: "  ".into(),
                description: String::new(),
                photo: None,
                receipt_msg_id: None,
                currency: "USD".into(),
                total_amount: 500,
                start_param: String::new(),
                extended_media: None,
            }),
        ));
        assert_eq!(empty_title_invoice.file_name, "Счёт · 5.00 USD");

        let kwd_invoice = describe_raw_media(&tl::enums::MessageMedia::Invoice(
            Box::new(tl::types::MessageMediaInvoice {
                shipping_address_requested: false,
                test: false,
                title: "Dinar".into(),
                description: String::new(),
                photo: None,
                receipt_msg_id: None,
                currency: "kwd".into(),
                total_amount: 1500,
                start_param: String::new(),
                extended_media: None,
            }),
        ));
        assert_eq!(kwd_invoice.file_name, "Dinar · 1.500 kwd");

        let giveaway_empty_desc = describe_raw_media(&tl::enums::MessageMedia::Giveaway(
            tl::types::MessageMediaGiveaway {
                only_new_subscribers: false,
                winners_are_visible: false,
                countries_iso2: None,
                prize_description: Some("".into()),
                channels: vec![1],
                quantity: 2,
                months: Some(3),
                stars: None,
                until_date: 0,
            },
        ));
        assert_eq!(giveaway_empty_desc.kind, "giveaway");
        assert_eq!(giveaway_empty_desc.file_name, "Розыгрыш · 2 × 3 мес. Premium");

        let giveaway_stars_fallback = describe_raw_media(&tl::enums::MessageMedia::Giveaway(
            tl::types::MessageMediaGiveaway {
                only_new_subscribers: false,
                winners_are_visible: false,
                countries_iso2: None,
                prize_description: Some("   ".into()),
                channels: vec![1],
                quantity: 1,
                months: None,
                stars: Some(500),
                until_date: 0,
            },
        ));
        assert_eq!(giveaway_stars_fallback.file_name, "Розыгрыш · 1 × 500 ⭐");

        let stream = describe_raw_media(&tl::enums::MessageMedia::VideoStream(
            tl::types::MessageMediaVideoStream {
                rtmp_stream: true,
                call: tl::types::InputGroupCall { id: 1, access_hash: 2 }.into(),
            },
        ));
        assert_eq!(stream.kind, "video_stream");
        assert_eq!(stream.file_name, "Прямая трансляция (RTMP)");

        let widget = describe_raw_media(&tl::enums::MessageMedia::Widget(
            tl::types::MessageMediaWidget {
                is_copy: false,
                can_query: false,
                background_query: false,
                width: 100,
                height: 100,
                payload: vec![],
                public_data: None,
                public_data_hash: None,
                chat_data: None,
                widget_id: None,
            },
        ));
        assert_eq!(widget.kind, "widget");

        let unsupported = describe_raw_media(&tl::enums::MessageMedia::Unsupported);
        assert_eq!(unsupported.kind, "unsupported");
    }

    #[test]
    fn todo_preserves_all_items_beyond_six_with_completion_marks() {
        for (count, list_title) in [(7, "Sprint"), (12, ""), (30, "Release checklist")] {
            let items: Vec<tl::enums::TodoItem> = (1..=count)
                .map(|id| {
                    tl::enums::TodoItem::Item(tl::types::TodoItem {
                        id,
                        title: tl::types::TextWithEntities {
                            text: format!("Task {id}"),
                            entities: vec![],
                        }
                        .into(),
                    })
                })
                .collect();
            let completions: Vec<tl::enums::TodoCompletion> = (1..=count)
                .filter(|id| id % 2 == 0)
                .map(|id| {
                    tl::enums::TodoCompletion::Completion(tl::types::TodoCompletion {
                        id,
                        completed_by: tl::types::PeerUser { user_id: 1 }.into(),
                        date: 1_700_000_000,
                    })
                })
                .collect();
            let info = describe_raw_media(&tl::enums::MessageMedia::ToDo(
                tl::types::MessageMediaToDo {
                    todo: tl::types::TodoList {
                        others_can_append: false,
                        others_can_complete: true,
                        title: tl::types::TextWithEntities {
                            text: list_title.into(),
                            entities: vec![],
                        }
                        .into(),
                        list: items,
                    }
                    .into(),
                    completions: Some(completions),
                },
            ));
            assert_eq!(info.kind, "todo");
            let lines: Vec<&str> = info.file_name.lines().collect();
            let expected_len = usize::from(!list_title.is_empty()) + count as usize;
            assert_eq!(lines.len(), expected_len, "todo must keep all {count} items");
            let offset = usize::from(!list_title.is_empty());
            if !list_title.is_empty() {
                assert_eq!(lines[0], list_title);
            }
            for id in 1..=count {
                let mark = if id % 2 == 0 { "☑" } else { "☐" };
                assert_eq!(lines[offset + (id - 1) as usize], format!("{mark} Task {id}"));
            }
        }
    }

    #[test]
    fn todo_disambiguates_checkbox_prefixed_and_multiline_titles() {
        let info = describe_raw_media(&tl::enums::MessageMedia::ToDo(
            tl::types::MessageMediaToDo {
                todo: tl::types::TodoList {
                    others_can_append: false,
                    others_can_complete: false,
                    title: tl::types::TextWithEntities {
                        text: "☐ Release\nChecklist".into(),
                        entities: vec![],
                    }
                    .into(),
                    list: vec![tl::enums::TodoItem::Item(tl::types::TodoItem {
                        id: 1,
                        title: tl::types::TextWithEntities {
                            text: "Line 1\nLine 2".into(),
                            entities: vec![],
                        }
                        .into(),
                    })],
                }
                .into(),
                completions: None,
            },
        ));
        assert_eq!(info.kind, "todo");
        assert_eq!(info.file_name, "\u{2060}☐ Release Checklist\n☐ Line 1 Line 2");
        let todo = info.todo.expect("structured todo payload");
        assert_eq!(todo.title, "☐ Release Checklist");
        assert_eq!(todo.items.len(), 1);
        assert_eq!(todo.items[0].id, 1);
        assert_eq!(todo.items[0].text, "Line 1 Line 2");
        assert!(!todo.items[0].completed);
    }

    #[test]
    fn todo_preserves_spoiler_and_formatting_entities_and_ignores_whitespace_only_entries() {
        let info = describe_raw_media(&tl::enums::MessageMedia::ToDo(
            tl::types::MessageMediaToDo {
                todo: tl::types::TodoList {
                    others_can_append: false,
                    others_can_complete: true,
                    title: tl::types::TextWithEntities {
                        text: "  🎉 Secret plan  ".into(),
                        entities: vec![tl::types::MessageEntitySpoiler {
                            offset: 5,
                            length: 6,
                        }
                        .into()],
                    }
                    .into(),
                    list: vec![
                        tl::enums::TodoItem::Item(tl::types::TodoItem {
                            id: 10,
                            title: tl::types::TextWithEntities {
                                text: "   \t\n  ".into(),
                                entities: vec![tl::types::MessageEntitySpoiler {
                                    offset: 0,
                                    length: 3,
                                }
                                .into()],
                            }
                            .into(),
                        }),
                        tl::enums::TodoItem::Item(tl::types::TodoItem {
                            id: 20,
                            title: tl::types::TextWithEntities {
                                text: "  ☐ Buy code  ".into(),
                                entities: vec![
                                    tl::types::MessageEntityBold {
                                        offset: 4,
                                        length: 3,
                                    }
                                    .into(),
                                    tl::types::MessageEntitySpoiler {
                                        offset: 8,
                                        length: 4,
                                    }
                                    .into(),
                                ],
                            }
                            .into(),
                        }),
                    ],
                }
                .into(),
                completions: Some(vec![tl::types::TodoCompletion {
                    id: 20,
                    completed_by: tl::types::PeerUser { user_id: 7 }.into(),
                    date: 100,
                }
                .into()]),
            },
        ));
        assert_eq!(info.kind, "todo");
        let todo = info.todo.expect("structured todo payload");
        // Leading "  " (2 UTF-16 units) trimmed -> offset 5 becomes 3 ("Secret" after "🎉 ").
        assert_eq!(todo.title, "🎉 Secret plan");
        assert_eq!(todo.title_entities.len(), 1);
        assert_eq!(todo.title_entities[0].kind, "spoiler");
        assert_eq!(todo.title_entities[0].offset, 3);
        assert_eq!(todo.title_entities[0].length, 6);
        assert_eq!(todo.items.len(), 1, "whitespace-only item must be ignored");
        let item = &todo.items[0];
        assert_eq!(item.id, 20);
        assert_eq!(item.text, "☐ Buy code");
        assert!(item.completed);
        assert_eq!(item.entities.len(), 2);
        assert_eq!(item.entities[0].kind, "bold");
        assert_eq!(item.entities[0].offset, 2);
        assert_eq!(item.entities[0].length, 3);
        assert_eq!(item.entities[1].kind, "spoiler");
        assert_eq!(item.entities[1].offset, 6);
        assert_eq!(item.entities[1].length, 4);
    }

    #[test]
    fn todo_ignores_whitespace_only_title_and_keeps_valid_items() {
        let info = describe_raw_media(&tl::enums::MessageMedia::ToDo(
            tl::types::MessageMediaToDo {
                todo: tl::types::TodoList {
                    others_can_append: false,
                    others_can_complete: true,
                    title: tl::types::TextWithEntities {
                        text: "   \n\t ".into(),
                        entities: vec![tl::types::MessageEntityBold {
                            offset: 0,
                            length: 2,
                        }
                        .into()],
                    }
                    .into(),
                    list: vec![tl::enums::TodoItem::Item(tl::types::TodoItem {
                        id: 1,
                        title: tl::types::TextWithEntities {
                            text: "Keep me".into(),
                            entities: vec![],
                        }
                        .into(),
                    })],
                }
                .into(),
                completions: None,
            },
        ));
        let todo = info.todo.expect("structured todo payload");
        assert_eq!(todo.title, "");
        assert!(todo.title_entities.is_empty());
        assert_eq!(todo.items.len(), 1);
        assert_eq!(todo.items[0].text, "Keep me");
        assert_eq!(info.file_name, "☐ Keep me");
    }

    #[test]
    fn todo_entity_normalization_handles_extreme_offsets_without_overflow() {
        let info = describe_raw_media(&tl::enums::MessageMedia::ToDo(
            tl::types::MessageMediaToDo {
                todo: tl::types::TodoList {
                    others_can_append: false,
                    others_can_complete: true,
                    title: tl::types::TextWithEntities {
                        text: "  Safe title  ".into(),
                        entities: vec![
                            tl::types::MessageEntitySpoiler {
                                offset: i32::MIN,
                                length: 10,
                            }
                            .into(),
                            tl::types::MessageEntitySpoiler {
                                offset: i32::MAX,
                                length: i32::MAX,
                            }
                            .into(),
                            tl::types::MessageEntityBold {
                                offset: 2,
                                length: 0,
                            }
                            .into(),
                            tl::types::MessageEntityBold {
                                offset: 2,
                                length: -5,
                            }
                            .into(),
                            tl::types::MessageEntitySpoiler {
                                offset: 2,
                                length: i32::MAX,
                            }
                            .into(),
                        ],
                    }
                    .into(),
                    list: vec![],
                }
                .into(),
                completions: None,
            },
        ));
        let todo = info.todo.expect("structured todo payload");
        assert_eq!(todo.title, "Safe title");
        assert_eq!(todo.title_entities.len(), 1);
        assert_eq!(todo.title_entities[0].kind, "spoiler");
        assert_eq!(todo.title_entities[0].offset, 0);
        assert_eq!(todo.title_entities[0].length, 10);
    }
}

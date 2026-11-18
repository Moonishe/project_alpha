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
    Message { message: Message, allow_ephemeral: bool },
    CustomEmoji(i64),
}

/// A downloadable picture: a photo thumbnail, a static sticker or an avatar.
#[derive(Clone)]
pub struct ImageSource {
    location: tl::enums::InputFileLocation,
    dc_id: Option<i32>,
    refresh: Option<ImageRefresh>,
    /// Exact byte length when Telegram supplied it for this thumbnail/original.
    expected_size: Option<usize>,
    pub width: i32,
    pub height: i32,
    /// File extension matching the image format.
    pub ext: &'static str,
}

impl Downloadable for ImageSource {
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        Some(self.location.clone())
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
        }
    }
}

pub fn describe(message: &Message) -> MediaInfo {
    describe_with(message, false)
}

/// Same as `describe`, but when `allow_ephemeral` is true the TTL gate on
/// images and playable formats is skipped: the user opted into keeping
/// self-destructing media, so a downloadable picture and file extension are
/// produced for it just like for ordinary media.
pub fn describe_with(message: &Message, allow_ephemeral: bool) -> MediaInfo {
    if message.action().is_some() {
        return MediaInfo::plain("service");
    }
    match message.media() {
        // A link preview is still an ordinary text message.
        None | Some(Media::WebPage(_)) => MediaInfo::plain("text"),
        Some(Media::Photo(photo)) => {
            let gated = photo.raw.ttl_seconds.is_some() && !allow_ephemeral;
            MediaInfo {
                file_ext: (!gated).then_some("jpg"),
                image: if gated {
                    None
                } else {
                    photo_image(
                        &photo.raw,
                        Some(ImageRefresh::Message {
                            message: message.clone(),
                            allow_ephemeral,
                        }),
                    )
                },
                ..MediaInfo::plain("photo")
            }
        }
        Some(Media::Document(document)) => document_info_with(
            &document.raw,
            allow_ephemeral,
            Some(ImageRefresh::Message {
                message: message.clone(),
                allow_ephemeral,
            }),
        ),
        Some(Media::Sticker(sticker)) => document_info_with(
            &sticker.document.raw,
            allow_ephemeral,
            Some(ImageRefresh::Message {
                message: message.clone(),
                allow_ephemeral,
            }),
        ),
        Some(Media::Contact(_)) => MediaInfo::plain("contact"),
        Some(Media::Poll(_)) => MediaInfo::plain("poll"),
        Some(Media::Geo(_) | Media::GeoLive(_) | Media::Venue(_)) => MediaInfo::plain("location"),
        Some(Media::Dice(_)) => MediaInfo::plain("dice"),
        Some(_) => MediaInfo::plain("media"),
    }
}

/// Extension for a preserved original document. Unlike `MediaInfo::file_ext`,
/// this is not a WebView-playability gate: QuickTime, FLAC and animated Lottie
/// files must keep their real format even when the UI can only show a preview.
pub(crate) fn document_preservation_ext(document: &tl::types::Document) -> String {
    let mime = document
        .mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let from_mime = match mime.as_str() {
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
    };
    if let Some(ext) = from_mime {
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
            }
            _ => None,
        })
        .unwrap_or_else(|| "bin".to_owned())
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
    ImageSource {
        location: tl::types::InputPeerPhotoFileLocation {
            big: false,
            peer: peer.into(),
            photo_id,
        }
        .into(),
        dc_id: None,
        refresh: None,
        expected_size: None,
        width: 160,
        height: 160,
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
            location: location(String::new()),
            dc_id: Some(document.dc_id),
            refresh: Some(ImageRefresh::CustomEmoji(document.id)),
            expected_size: usize::try_from(document.size).ok(),
            width: 100,
            height: 100,
            ext: "webp",
        });
    }
    let (thumb_size, width, height, expected_size) = pick_thumb(document.thumbs.as_deref()?)?;
    Some(ImageSource {
        location: location(thumb_size),
        dc_id: Some(document.dc_id),
        refresh: Some(ImageRefresh::CustomEmoji(document.id)),
        expected_size,
        width,
        height,
        // Preview frames of emoji are WebP whatever their size type says.
        ext: "webp",
    })
}

/// Runs a download and, only for Telegram's FILE_REFERENCE_EXPIRED RPC error,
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
        Err(first) if first.code == "FILE_REFERENCE_EXPIRED" => match refresh(source).await? {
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
    let mut bytes = Vec::new();
    let mut download = client.iter_download(source);
    while let Some(chunk) = download.next().await? {
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Fetch policy with injectable I/O. The download result carries the source
/// used for that attempt, so validation never falls back to the stale size.
async fn fetch_with<S, D, R, DFut, RFut>(
    source: S,
    path: &Path,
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
    let (bytes, used_source) = with_fresh_reference(
        source,
        move |source| {
            let download = download(source.clone());
            async move {
                let bytes = download.await?;
                Ok((bytes, source))
            }
        },
        refresh,
    )
    .await?;
    commit_image(path, &bytes, expected_size(&used_source))
}

/// Downloads `source` to `path`. The file appears under its final name only
/// once complete, so a half-written picture is never served.
pub async fn fetch(client: &Client, source: &ImageSource, path: &Path) -> Result<(), UiError> {
    let download_client = client.clone();
    let refresh_client = client.clone();
    fetch_with(
        source.clone(),
        path,
        |source| source.expected_size,
        move |source| {
            let client = download_client.clone();
            async move { download_image(&client, &source).await }
        },
        move |source| {
            let client = refresh_client.clone();
            async move { refresh_image_source(&client, &source).await }
        },
    )
    .await
}

/// Validates and atomically installs a downloaded image. Every failure removes
/// the partial file; an older complete cache entry, if any, is left untouched.
fn commit_image(path: &Path, bytes: &[u8], expected_size: Option<usize>) -> Result<(), UiError> {
    let partial = path.with_extension("part");
    let result = (|| {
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
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(&partial, bytes)?;
        std::fs::rename(&partial, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    result
}

fn photo_image(
    media: &tl::types::MessageMediaPhoto,
    refresh: Option<ImageRefresh>,
) -> Option<ImageSource> {
    // describe_with owns the TTL policy; rejecting it here again would also
    // block callers whose save_ttl opt-in explicitly lifted that gate.
    let Some(tl::enums::Photo::Photo(photo)) = &media.photo else {
        return None;
    };
    let (thumb_size, width, height, expected_size) = pick_thumb(&photo.sizes)?;
    Some(ImageSource {
        location: tl::types::InputPhotoFileLocation {
            id: photo.id,
            access_hash: photo.access_hash,
            file_reference: photo.file_reference.clone(),
            thumb_size,
        }
        .into(),
        dc_id: Some(photo.dc_id),
        refresh,
        expected_size,
        width,
        height,
        ext: "jpg",
    })
}

fn document_info_with(
    media: &tl::types::MessageMediaDocument,
    allow_ephemeral: bool,
    refresh: Option<ImageRefresh>,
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
            }
            A::ImageSize(size) => image_size = Some((size.w, size.h)),
            A::Filename(name) => file_name = name.file_name.clone(),
            _ => {}
        }
    }

    let mime = document.mime_type.as_str();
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
            location: location(String::new()),
            dc_id: Some(document.dc_id),
            refresh,
            expected_size: usize::try_from(document.size).ok(),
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
            .map(|(thumb_size, width, height, expected_size)| ImageSource {
                location: location(thumb_size),
                dc_id: Some(document.dc_id),
                refresh,
                expected_size,
                width,
                height,
                ext: "jpg",
            })
    };

    // Formats the WebView can play. Anything else stays a plain file row.
    let file_ext = match (kind, mime) {
        _ if gated => None,
        ("video" | "gif" | "round", "video/mp4") => Some("mp4"),
        ("video" | "gif", "video/webm") => Some("webm"),
        // Video stickers loop like GIFs; animated (Lottie) ones stay a frame.
        ("sticker", "video/webm") => Some("webm"),
        ("voice" | "audio", "audio/ogg") => Some("ogg"),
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
    }
}

/// Picks the largest thumbnail that still fits `MAX_THUMB_SIDE`, or the
/// smallest one when all are bigger. Returns its type and dimensions.
fn pick_thumb(sizes: &[tl::enums::PhotoSize]) -> Option<(String, i32, i32, Option<usize>)> {
    let downloadable = sizes.iter().filter_map(|size| match size {
        tl::enums::PhotoSize::Size(s) => Some((
            s.r#type.clone(),
            s.w,
            s.h,
            usize::try_from(s.size).ok(),
        )),
        tl::enums::PhotoSize::Progressive(s) => Some((
            s.r#type.clone(),
            s.w,
            s.h,
            s.sizes.iter().max().and_then(|size| usize::try_from(*size).ok()),
        )),
        _ => None,
    });
    type Candidate = (String, i32, i32, Option<usize>);
    let (mut fitting, mut smallest): (Option<Candidate>, Option<Candidate>) = (None, None);
    for candidate in downloadable {
        let side = candidate.1.max(candidate.2);
        if side <= MAX_THUMB_SIDE && fitting.as_ref().is_none_or(|f| side > f.1.max(f.2)) {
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
            "oxigram-media-fetch-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn refreshed_source_size_validates_the_retry() {
        #[derive(Clone)]
        struct SizedSource {
            expected_size: Option<usize>,
            fresh: bool,
        }

        let dir = temp_image_dir("fresh-size");
        let path = dir.join("photo.jpg");
        fetch_with(
            SizedSource {
                expected_size: Some(4),
                fresh: false,
            },
            &path,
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
        let partial = path.with_extension("part");
        std::fs::write(&partial, b"stale partial").unwrap();

        let err = commit_image(&path, b"short", Some(12)).unwrap_err();
        assert_eq!(err.code, "MEDIA_INCOMPLETE");
        assert!(!path.exists(), "a short response must not become a cache hit");
        assert!(!partial.exists(), "a failed response must not leave a partial file");
    }

    #[test]
    fn rename_failure_removes_the_partial_image() {
        let dir = temp_image_dir("rename");
        let path = dir.join("photo.jpg");
        let partial = path.with_extension("part");
        std::fs::create_dir(&path).unwrap(); // Renaming a file over a directory fails.

        commit_image(&path, b"exact", Some(5)).unwrap_err();
        assert!(!partial.exists());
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
        let source = photo_image(&media, None).expect("TTL photo source after the caller allowed it");
        assert_eq!((source.width, source.height, source.ext), (320, 240, "jpg"));
        assert_eq!(source.expected_size, Some(7_680));
    }
}

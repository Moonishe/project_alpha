//! Byte-range playback using the existing oximedia scheme. A profile song
//! has no chat message ID. Never invent one or mix it with the message cache.
use super::{ProfileMedia, Scope, active, checkout, fetch_music, invalid_page};
use crate::{
    commands::ensure_main_window,
    download,
    error::UiError,
    media,
    media_stream::{self, ByteRange, error_response},
    tg::{Handles, Telegram},
};
use grammers_client::{media::Downloadable, tl};
use grammers_session::types::PeerRef;
use std::time::{Duration, Instant};
use tauri::{
    Manager, State,
    http::{Request, Response},
};

const BLOCK: u64 = download::MAX_CHUNK_SIZE as u64;
const PLAYBACK_LIFETIME: Duration = Duration::from_secs(3 * 60 * 60);

#[derive(Clone)]
pub(super) struct Audio {
    id: i64,
    dc: i32,
    size: u64,
    mime: &'static str,
    access_hash: i64,
    file_reference: Vec<u8>,
}

impl Audio {
    pub(super) fn from_document(doc: &tl::types::Document) -> Option<Self> {
        if doc.size <= 0
            || doc.id == 0
            || doc.dc_id <= 0
            || !doc
                .attributes
                .iter()
                .any(|attr| matches!(attr, tl::enums::DocumentAttribute::Audio(a) if !a.voice))
        {
            return None;
        }
        let mime = match doc
            .mime_type
            .split(';')
            .next()?
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "audio/mpeg" | "audio/mp3" | "audio/x-mp3" => "audio/mpeg",
            "audio/ogg" | "application/ogg" | "audio/opus" => "audio/ogg",
            "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "audio/mp4",
            "audio/flac" | "audio/x-flac" => "audio/flac",
            "audio/aac" => "audio/aac",
            "audio/wav" | "audio/x-wav" | "audio/wave" => "audio/wav",
            "audio/webm" => "audio/webm",
            _ => return None,
        };
        Some(Self {
            id: doc.id,
            dc: doc.dc_id,
            size: u64::try_from(doc.size).ok()?,
            mime,
            access_hash: doc.access_hash,
            file_reference: doc.file_reference.clone(),
        })
    }
}

impl Downloadable for Audio {
    fn dc_id(&self) -> Option<i32> {
        Some(self.dc)
    }
    fn size(&self) -> Option<usize> {
        usize::try_from(self.size).ok()
    }
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        Some(
            tl::types::InputDocumentFileLocation {
                id: self.id,
                access_hash: self.access_hash,
                file_reference: self.file_reference.clone(),
                thumb_size: String::new(),
            }
            .into(),
        )
    }
}

#[derive(Clone)]
pub(super) struct Playback {
    key: String,
    scope: Scope,
    audio: Audio,
    position: i32,
    expires: Instant,
}

impl ProfileMedia {
    pub(super) fn forget_playback_slot(&self, slot: &str, generation: u64) {
        let mut generations = self.playback_generations.lock();
        let floor = generations.entry(slot.to_owned()).or_insert(generation);
        *floor = (*floor).max(generation);
        let floor = *floor;
        self.playing
            .lock()
            .retain(|playback| playback.scope.slot != slot || playback.scope.generation >= floor);
    }

    fn issue(&self, scope: Scope, audio: Audio, position: i32) -> Result<String, UiError> {
        let mut key = [0u8; 32];
        rand::fill(&mut key);
        let key = hex::encode(key);
        // Keep the slot generation floor locked through insertion. A request
        // captured before logout/adopt cannot issue a fresh playable URL after
        // `forget_playback_slot` has already purged the old one.
        let mut generations = self.playback_generations.lock();
        let floor = generations
            .entry(scope.slot.clone())
            .or_insert(scope.generation);
        if scope.generation < *floor {
            return Err(unavailable());
        }
        if scope.generation > *floor {
            *floor = scope.generation;
            self.playing
                .lock()
                .retain(|p| p.scope.slot != scope.slot || p.scope.generation >= scope.generation);
        }
        let mut active = self.playing.lock();
        let now = Instant::now();
        // A late response from a retired login must not evict a newer player.
        if active.iter().any(|p| {
            p.expires > now && p.scope.slot == scope.slot && p.scope.generation > scope.generation
        }) {
            return Err(unavailable());
        }
        active.retain(|p| {
            p.expires > now && p.scope.slot == scope.slot && p.scope.generation == scope.generation
        });
        // Keep a small overlap so a late response from the previous selection
        // cannot invalidate the URL the user actually chose.
        if active.len() >= 8 {
            active.pop_front();
        }
        active.push_back(Playback {
            key: key.clone(),
            scope,
            audio,
            position,
            expires: now + PLAYBACK_LIFETIME,
        });
        #[cfg(windows)]
        let url = format!("http://{}.localhost/p/{key}", media_stream::SCHEME);
        #[cfg(not(windows))]
        let url = format!("{}://localhost/p/{key}", media_stream::SCHEME);
        Ok(url)
    }

    fn playback(&self, path: &str) -> Option<Playback> {
        let key = path.strip_prefix("/p/")?;
        if key.len() != 64 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let mut active = self.playing.lock();
        active.retain(|p| p.expires > Instant::now());
        active.iter().find(|p| p.key == key).cloned()
    }

    fn renew(
        &self,
        playback: &Playback,
        document: &tl::enums::Document,
        fresh: Audio,
    ) -> Option<Audio> {
        {
            let mut active = self.playing.lock();
            let now = Instant::now();
            let selected = active
                .iter()
                .find(|p| p.key == playback.key && p.expires > now)?;
            // Concurrent range requests can refresh the same expired document.
            // A delayed retry must not replace a reference already renewed.
            if selected.audio.file_reference != playback.audio.file_reference {
                return Some(selected.audio.clone());
            }
            for item in active.iter_mut().filter(|p| {
                p.scope == playback.scope
                    && p.audio.id == playback.audio.id
                    && p.audio.file_reference == playback.audio.file_reference
            }) {
                item.audio = fresh.clone();
            }
        }
        self.track(&playback.scope, document, playback.position);
        Some(fresh)
    }
}

fn unavailable() -> UiError {
    UiError::new(
        "PROFILE_TRACK_UNAVAILABLE",
        "Трек больше недоступен в профиле",
    )
}

fn find_audio(
    response: tl::enums::users::SavedMusic,
    id: i64,
) -> Option<(tl::enums::Document, Audio)> {
    let tl::enums::users::SavedMusic::Music(page) = response else {
        return None;
    };
    page.documents.into_iter().find_map(|doc| {
        let audio = match &doc {
            tl::enums::Document::Document(d) if d.id == id => Audio::from_document(d)?,
            _ => return None,
        };
        Some((doc, audio))
    })
}

#[tauri::command]
pub(crate) async fn profile_music_url(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
    document_id: String,
    position: i32,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let id = document_id.parse::<i64>().map_err(|_| invalid_page())?;
    let (handles, peer) = checkout(&tg, &slot, peer_id).await?;
    let scope = Scope::new(&handles, peer_id);
    let audio = match registry.get(&scope, id).and_then(|a| a.audio) {
        Some(audio) => audio,
        None => {
            // Old entries may have left the bounded reference cache. The
            // position is a hint only, never play a different song in its place.
            let page = fetch_music(&handles, &peer, position, 1).await?;
            active(&tg, &handles).await?;
            let (document, audio) = find_audio(page, id).ok_or_else(unavailable)?;
            registry.track(&scope, &document, position);
            audio
        }
    };
    active(&tg, &handles).await?;
    registry.issue(scope, audio, position)
}

pub(super) async fn refresh(
    handles: &Handles,
    peer: &PeerRef,
    audio: &Audio,
) -> Result<Option<(tl::enums::Document, Audio)>, UiError> {
    let request = tl::functions::users::GetSavedMusicById {
        id: peer.into(),
        documents: vec![
            tl::types::InputDocument {
                id: audio.id,
                access_hash: audio.access_hash,
                file_reference: audio.file_reference.clone(),
            }
            .into(),
        ],
    };
    let response = download::timed("refresh profile music", download::METADATA_TIMEOUT, async {
        handles.client.invoke(&request).await.map_err(UiError::from)
    })
    .await?;
    Ok(refreshed_audio(response, audio))
}

fn refreshed_audio(
    response: tl::enums::users::SavedMusic,
    audio: &Audio,
) -> Option<(tl::enums::Document, Audio)> {
    find_audio(response, audio.id)
        .filter(|(_, new)| new.size == audio.size && new.mime == audio.mime)
}

/// SafeDownloadIter advances by actual payload length. A short response can
/// land entirely before the requested start, even with a known document size.
struct AudioRange<'a> {
    range: &'a ByteRange,
    total: u64,
    next: u64,
    out: Vec<u8>,
}

impl<'a> AudioRange<'a> {
    fn new(range: &'a ByteRange, total: u64) -> Result<Self, UiError> {
        if range.end >= total
            || range.start > range.end
            || range.end - range.start >= media_stream::MAX_STREAM_SLICE
        {
            return Err(invalid_page());
        }
        Ok(Self {
            range,
            total,
            next: range.start / BLOCK * BLOCK,
            out: Vec::with_capacity((range.end - range.start + 1) as usize),
        })
    }

    fn complete(&self) -> bool {
        self.next > self.range.end
    }

    fn push(&mut self, bytes: &[u8]) -> Result<(), UiError> {
        let len = bytes.len() as u64;
        if self.complete() || len == 0 || len > BLOCK || len > self.total - self.next {
            return Err(UiError::new("STREAM_BAD_CHUNK", "Некорректный блок аудио"));
        }
        let first = self.range.start.saturating_sub(self.next);
        let end = (self.range.end - self.next + 1).min(len);
        if first < end {
            self.out
                .extend_from_slice(&bytes[first as usize..end as usize]);
        }
        self.next += len;
        Ok(())
    }

    fn finish(self) -> Result<Vec<u8>, UiError> {
        if self.out.len() as u64 != self.range.end - self.range.start + 1 {
            return Err(UiError::new("STREAM_SHORT_CHUNK", "Неполный блок аудио"));
        }
        Ok(self.out)
    }
}

async fn read_range(
    tg: &Telegram,
    handles: &Handles,
    audio: &Audio,
    range: &ByteRange,
) -> Result<Vec<u8>, UiError> {
    let mut out = AudioRange::new(range, audio.size)?;
    let first = i32::try_from(out.next / BLOCK).map_err(|_| invalid_page())?;
    let mut iter =
        download::SafeDownloadIter::new(handles.media_client().clone(), audio).skip_chunks(first);
    active(tg, handles).await?;
    while !out.complete() {
        let chunk = download::guarded_chunk(None, Duration::from_secs(25), iter.next()).await?;
        active(tg, handles).await?;
        let Some(bytes) = chunk else {
            break;
        };
        out.push(&bytes)?;
    }
    out.finish()
}

pub(crate) async fn handle_request<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Some(registry) = app.try_state::<ProfileMedia>() else {
        return error_response(503, "Profile unavailable");
    };
    let Some(playback) = registry.playback(request.uri().path()) else {
        return error_response(404, "Track unavailable");
    };
    let Some(tg) = app.try_state::<Telegram>() else {
        return error_response(503, "Backend unavailable");
    };
    let scope = &playback.scope;
    let Ok((handles, peer)) = checkout(&tg, &scope.slot, scope.peer).await else {
        return error_response(403, "Profile unavailable");
    };
    if handles.generation != scope.generation || active(&tg, &handles).await.is_err() {
        return error_response(403, "Account changed");
    }
    let audio = &playback.audio;
    if request.method() == "HEAD" {
        return media_stream::build_head_response(audio.mime, audio.size);
    }
    let header = request.headers().get("range").and_then(|v| v.to_str().ok());
    let Ok(range) = media_stream::parse_http_range(header, audio.size) else {
        let mut response = error_response(416, "Range Not Satisfiable");
        if let Ok(value) = format!("bytes */{}", audio.size).parse() {
            response.headers_mut().insert("Content-Range", value);
        }
        return response;
    };
    let bytes = media::with_fresh_reference(
        audio.clone(),
        |source| {
            let (tg, handles, range) = (tg.inner(), &handles, &range);
            async move { read_range(tg, handles, &source, range).await }
        },
        |_| async {
            active(&tg, &handles).await?;
            let fresh = refresh(&handles, &peer, audio).await?;
            active(&tg, &handles).await?;
            Ok(fresh.and_then(|(doc, new)| registry.renew(&playback, &doc, new)))
        },
    )
    .await;
    if active(&tg, &handles).await.is_err() {
        return error_response(403, "Account changed");
    }
    match bytes {
        Ok(out) => media_stream::build_slice_response(audio.mime, audio.size, range, out),
        Err(_) => error_response(502, "Audio unavailable"),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::song;
    use super::*;

    #[test]
    fn seeks_across_block_and_final_short_block_without_repeating_prefix() {
        let total = BLOCK * 2 + 9;
        let range = ByteRange {
            start: BLOCK - 4,
            end: total - 4,
            partial: true,
        };
        let mut part = AudioRange::new(&range, total).unwrap();
        for (i, size) in [BLOCK, BLOCK, 9].into_iter().enumerate() {
            part.push(&vec![i as u8; size as usize]).unwrap();
        }
        let out = part.finish().unwrap();
        assert_eq!(out.len() as u64, range.end - range.start + 1);
        assert_eq!(&out[..5], &[0, 0, 0, 0, 1]);
        assert_eq!(&out[out.len() - 7..], &[1, 2, 2, 2, 2, 2, 2]);
        let response = media_stream::build_slice_response("audio/mpeg", total, range, out);
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["Content-Type"], "audio/mpeg");
        assert_eq!(
            response.headers()["Content-Length"],
            (BLOCK + 10).to_string()
        );
    }

    #[test]
    fn corrupted_or_empty_audio_blocks_cannot_be_published() {
        let range = ByteRange {
            start: 1,
            end: 6,
            partial: true,
        };
        let mut part = AudioRange::new(&range, 8).unwrap();
        for len in [0, 9] {
            assert!(part.push(&vec![0; len]).is_err());
        }
        assert!(part.out.is_empty());
        part.push(&[3; 8]).unwrap();
        assert!(part.push(&[4]).is_err());
        assert_eq!(part.finish().unwrap(), vec![3; 6]);
        let mut part = AudioRange::new(&range, BLOCK * 2).unwrap();
        assert!(part.push(&vec![0; BLOCK as usize + 1]).is_err());
    }

    #[test]
    fn premature_eof_cannot_return_a_partial_slice() {
        let range = media_stream::parse_http_range(Some("bytes=2-6"), 8).unwrap();
        for len in 0..7 {
            let mut part = AudioRange::new(&range, 8).unwrap();
            if len != 0 {
                part.push(&[1; 8][..len]).unwrap();
            }
            assert!(!part.complete());
            assert_eq!(part.finish().unwrap_err().code, "STREAM_SHORT_CHUNK");
        }
    }

    #[test]
    fn short_nonfinal_fragments_reconstruct_an_exact_block() {
        let range = media_stream::parse_http_range(Some("bytes=0-524287"), 2 * BLOCK).unwrap();
        let mut part = AudioRange::new(&range, 2 * BLOCK).unwrap();
        part.push(&vec![1; 128 * 1024]).unwrap();
        assert!(!part.complete());
        part.push(&vec![2; 384 * 1024]).unwrap();
        assert!(part.complete());
        let out = part.finish().unwrap();
        assert_eq!(out.len() as u64, BLOCK);
        assert_eq!(&out[128 * 1024 - 1..=128 * 1024], &[1, 2]);
    }

    #[test]
    fn unaligned_seeks_skip_whole_fragments_and_trim_the_last_one() {
        let data = (0..BLOCK * 3 + 57)
            .map(|n| (n % 251) as u8)
            .collect::<Vec<_>>();
        let total = data.len() as u64;
        for header in [
            "bytes=524305-524305",
            "bytes=917507-1048597",
            "bytes=-50",
            "bytes=1111111-",
            "bytes=0-1048575",
        ] {
            let range = media_stream::parse_http_range(Some(header), total).unwrap();
            let mut part = AudioRange::new(&range, total).unwrap();
            let mut cursor = (range.start / BLOCK * BLOCK) as usize;
            for len in [2, 15, 131_075, 260_100, 419_430, 90_112, 524_288, 524_288] {
                if part.complete() {
                    break;
                }
                let end = (cursor + len).min(data.len());
                part.push(&data[cursor..end]).unwrap();
                cursor = end;
            }
            assert_eq!(
                part.finish().unwrap(),
                &data[range.start as usize..=range.end as usize],
                "{header}"
            );
        }
    }

    #[test]
    fn selected_audio_is_never_replaced_by_the_new_occupant_of_its_position() {
        let response = tl::types::users::SavedMusic {
            count: 2,
            documents: vec![song(21).into(), song(43).into()],
        };
        assert!(find_audio(response.clone().into(), 4).is_none());
        assert_eq!(find_audio(response.into(), 43).unwrap().1.id, 43);
    }

    #[test]
    fn delayed_previous_login_cannot_discard_a_current_playback() {
        let registry = ProfileMedia::default();
        let scope = Scope {
            slot: "a".into(),
            peer: 54,
            generation: 3,
        };
        let audio = Audio::from_document(&song(12)).unwrap();
        let url = registry.issue(scope.clone(), audio.clone(), 1).unwrap();
        assert!(
            registry
                .issue(
                    Scope {
                        generation: 2,
                        ..scope.clone()
                    },
                    audio,
                    1
                )
                .is_err()
        );
        let active = registry
            .playback(tauri::Url::parse(&url).unwrap().path())
            .unwrap();
        assert_eq!(active.scope, scope);
        assert_eq!(active.audio.id, 12);
    }

    #[test]
    fn retired_generation_cannot_issue_playback_after_purge() {
        let registry = ProfileMedia::default();
        let old = Scope {
            slot: "a".into(),
            peer: 54,
            generation: 3,
        };
        let audio = Audio::from_document(&song(12)).unwrap();
        registry.forget_slot(&old.slot, old.generation + 1);
        assert!(registry.issue(old.clone(), audio.clone(), 1).is_err());
        assert!(registry.playing.lock().is_empty());

        let current = Scope {
            generation: old.generation + 1,
            ..old
        };
        assert!(registry.issue(current, audio, 1).is_ok());
        assert_eq!(registry.playing.lock().len(), 1);
    }

    #[test]
    fn a_refresh_rejects_a_different_document_size_or_audio_format() {
        let old = Audio::from_document(&song(42)).unwrap();
        let mut resized = song(42);
        resized.size += 1;
        let mut changed_type = song(42);
        changed_type.mime_type = "audio/flac".into();
        for doc in [song(43), resized, changed_type] {
            let response = tl::types::users::SavedMusic {
                count: 1,
                documents: vec![doc.into()],
            };
            assert!(refreshed_audio(response.into(), &old).is_none());
        }
    }

    #[test]
    fn fresh_reference_updates_audio_cover_and_other_ranges_for_this_profile_only() {
        let registry = ProfileMedia::default();
        let scope = Scope {
            slot: "a".into(),
            peer: 54,
            generation: 3,
        };
        let other = Scope {
            peer: 55,
            ..scope.clone()
        };
        let original = song(12);
        let audio = Audio::from_document(&original).unwrap();
        registry.track(&scope, &original.clone().into(), 1).unwrap();
        let issue = |scope: &Scope| {
            let url = registry.issue(scope.clone(), audio.clone(), 1).unwrap();
            tauri::Url::parse(&url).unwrap().path().to_owned()
        };
        let first = issue(&scope);
        let second = issue(&scope);
        let unrelated = issue(&other);
        let snapshot = registry.playback(&first).unwrap();
        let fresh = |reference: u8| {
            let mut doc = original.clone();
            doc.file_reference = vec![reference];
            let response = tl::types::users::SavedMusic {
                count: 1,
                documents: vec![doc.into()],
            };
            let (doc, audio) = refreshed_audio(response.into(), &snapshot.audio).unwrap();
            registry
                .renew(&snapshot, &doc, audio)
                .unwrap()
                .file_reference
        };
        assert_eq!(fresh(88), [88]);
        // A late second response to the same expired reference is discarded.
        assert_eq!(fresh(66), [88]);
        for path in [first, second] {
            assert_eq!(registry.playback(&path).unwrap().audio.file_reference, [88]);
        }
        assert_eq!(
            registry.playback(&unrelated).unwrap().audio.file_reference,
            original.file_reference
        );
        let entry = registry.get(&scope, original.id).unwrap();
        assert_eq!(entry.audio.unwrap().file_reference, [88]);
        let tl::enums::InputFileLocation::InputDocumentFileLocation(cover) =
            entry.image.unwrap().to_raw_input_location().unwrap()
        else {
            panic!("expected a document cover");
        };
        assert_eq!(cover.file_reference, [88]);
    }

    #[test]
    fn playback_url_is_opaque_short_lived_and_invalidated_by_another_slot() {
        let registry = ProfileMedia::default();
        let scope = Scope {
            slot: "demo-account".into(),
            peer: 177,
            generation: 8,
        };
        let audio = Audio::from_document(&song(12)).unwrap();
        let url = registry.issue(scope.clone(), audio.clone(), 2).unwrap();
        let parsed = tauri::Url::parse(&url).unwrap();
        assert!(!url.contains("demo-account"));
        assert_eq!(registry.playback(parsed.path()).unwrap().scope, scope);
        assert!(
            registry
                .playback(&format!("{}/other", parsed.path()))
                .is_none()
        );
        assert!(registry.playback("/p/").is_none());
        registry
            .issue(
                Scope {
                    slot: "b".into(),
                    ..scope.clone()
                },
                audio.clone(),
                2,
            )
            .unwrap();
        assert!(registry.playback(parsed.path()).is_none());
        let url = registry.issue(scope, audio, 2).unwrap();
        registry.playing.lock()[0].expires = Instant::now();
        assert!(
            registry
                .playback(tauri::Url::parse(&url).unwrap().path())
                .is_none()
        );
    }
}

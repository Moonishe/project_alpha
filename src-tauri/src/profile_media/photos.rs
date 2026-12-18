//! Profile photo history is paged by user-photo offset or chat service-message id.
//! Only ids and known dates leave Rust. Never resolve an old id against another peer.
use super::*;

const PAGE: i32 = 24;

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfilePhoto {
    pub id: String,
    pub date: Option<i32>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProfilePhotoPage {
    pub photos: Vec<ProfilePhoto>,
    pub total: i32,
    pub next_cursor: Option<i32>,
}

struct Page {
    photos: Vec<(tl::enums::Photo, Option<i32>)>,
    total: i32,
    next: Option<i32>,
}

fn user_page(
    cursor: i32,
    photos: Vec<tl::enums::Photo>,
    count: Option<i32>,
) -> Result<Page, UiError> {
    let length = i32::try_from(photos.len()).map_err(|_| invalid_page())?;
    let after = cursor.checked_add(length).ok_or_else(invalid_page)?;
    let total = count.unwrap_or(after).max(after);
    Ok(Page {
        photos: photos.into_iter().map(|photo| (photo, None)).collect(),
        total,
        next: (length > 0 && after < total).then_some(after),
    })
}

fn chat_page(
    peer_id: i64,
    cursor: i32,
    messages: Vec<tl::enums::Message>,
    count: Option<i32>,
) -> Page {
    let length = messages.len() as i32;
    let total = count.unwrap_or(length).max(length);
    // Deletions, duplicates and empty service messages also consume an offset.
    let next = messages
        .iter()
        .map(|message| message.id())
        .filter(|&id| id > 0 && (cursor == 0 || id < cursor))
        .min()
        .filter(|_| length < total);
    let photos = messages
        .into_iter()
        .filter_map(|message| {
            let tl::enums::Message::Service(service) = message else {
                return None;
            };
            if chats::raw_peer_dialog_id(&service.peer_id) != peer_id {
                return None;
            }
            let tl::enums::MessageAction::ChatEditPhoto(action) = service.action else {
                return None;
            };
            Some((action.photo, (service.date > 0).then_some(service.date)))
        })
        .collect();
    Page {
        photos,
        total,
        next,
    }
}

async fn fetch_page(
    handles: &Handles,
    peer: PeerRef,
    peer_id: i64,
    cursor: i32,
) -> Result<Page, UiError> {
    if cursor < 0 || (peer.id.kind() == PeerKind::User && cursor > i32::MAX - PAGE) {
        return Err(invalid_page());
    }
    download::timed("profile photos", download::METADATA_TIMEOUT, async {
        if peer.id.kind() == PeerKind::User {
            use tl::enums::photos::Photos;
            let raw = handles
                .client
                .invoke(&tl::functions::photos::GetUserPhotos {
                    user_id: peer.into(),
                    offset: cursor,
                    max_id: 0,
                    limit: PAGE,
                })
                .await?;
            return match raw {
                Photos::Photos(page) => user_page(cursor, page.photos, None),
                Photos::Slice(page) => user_page(cursor, page.photos, Some(page.count)),
            };
        }
        use tl::enums::messages::Messages;
        let raw = handles
            .client
            .invoke(&tl::functions::messages::Search {
                peer: peer.into(),
                q: String::new(),
                from_id: None,
                saved_peer_id: None,
                saved_reaction: None,
                top_msg_id: None,
                filter: tl::enums::MessagesFilter::InputMessagesFilterChatPhotos,
                min_date: 0,
                max_date: 0,
                offset_id: cursor,
                add_offset: 0,
                limit: PAGE,
                max_id: 0,
                min_id: 0,
                hash: 0,
            })
            .await?;
        Ok(match raw {
            Messages::Messages(page) => chat_page(peer_id, cursor, page.messages, None),
            Messages::Slice(page) => chat_page(peer_id, cursor, page.messages, Some(page.count)),
            Messages::ChannelMessages(page) => {
                chat_page(peer_id, cursor, page.messages, Some(page.count))
            }
            Messages::NotModified(_) => return Err(invalid_page()),
        })
    })
    .await
}

impl ProfileMedia {
    fn remember_photos(&self, scope: &Scope, page: Page) -> ProfilePhotoPage {
        // Hold the floor lock through the cache insertion. `forget_slot` takes
        // these locks in the same order, so an in-flight old-generation page
        // either lands before the purge or is rejected after it.
        let mut generations = self.photo_generations.lock();
        let floor = generations
            .entry(scope.slot.clone())
            .or_insert(scope.generation);
        if *floor > scope.generation {
            return ProfilePhotoPage {
                photos: Vec::new(),
                total: page.total,
                next_cursor: page.next,
            };
        }
        if *floor < scope.generation {
            *floor = scope.generation;
        }
        let generation = *floor;
        let mut photos = Vec::new();
        let mut seen = rustc_hash::FxHashSet::default();
        let mut cache = self.photos.lock();
        cache.retain(|(s, _, _)| s.slot != scope.slot || s.generation >= generation);
        for (raw, set_at) in page.photos {
            let tl::enums::Photo::Photo(photo) = raw else {
                continue;
            };
            let Some(source) = media::photo_source(&photo, i32::MAX) else {
                continue;
            };
            if photo.id == 0 || !seen.insert(photo.id) {
                continue;
            }
            let date = set_at.unwrap_or(photo.date);
            photos.push(ProfilePhoto {
                id: photo.id.to_string(),
                date: (date > 0).then_some(date),
            });
            cache.retain(|(s, id, _)| s != scope || *id != photo.id);
            cache.push_back((scope.clone(), photo.id, source));
            if cache.len() > MAX_REFERENCES {
                cache.pop_front();
            }
        }
        ProfilePhotoPage {
            photos,
            total: page.total,
            next_cursor: page.next,
        }
    }

    fn photo_source(&self, scope: &Scope, photo_id: i64) -> Option<media::ImageSource> {
        self.photos
            .lock()
            .iter()
            .rev()
            .find(|(s, id, _)| s == scope && *id == photo_id)
            .map(|(_, _, image)| image.clone())
    }
}

#[tauri::command]
pub(crate) async fn profile_photos(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
    cursor: i32,
) -> Result<ProfilePhotoPage, UiError> {
    ensure_main_window(&window)?;
    let (handles, peer) = checkout_peer(&tg, &slot, peer_id).await?;
    let page = fetch_page(&handles, peer, peer_id, cursor).await?;
    active(&tg, &handles).await?;
    Ok(registry.remember_photos(&Scope::new(&handles, peer_id), page))
}

#[tauri::command]
pub(crate) async fn profile_photo(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    registry: State<'_, ProfileMedia>,
    slot: String,
    peer_id: i64,
    photo_id: String,
    cursor: Option<i32>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let id = photo_id
        .parse::<i64>()
        .ok()
        .filter(|id| *id != 0)
        .ok_or_else(invalid_page)?;
    let (handles, peer) = checkout_peer(&tg, &slot, peer_id).await?;
    let scope = Scope::new(&handles, peer_id);
    let key = crate::tg::MediaKey::ProfilePhoto {
        slot,
        generation: scope.generation,
        peer_id,
        photo_id: id,
        from_history: cursor.is_some(),
    };
    let path = tg
        .media_flight(key, || async {
            let refresh = || async {
                let page =
                    fetch_page(&handles, peer, peer_id, cursor.ok_or_else(invalid_page)?).await?;
                active(&tg, &handles).await?;
                let result = registry.remember_photos(&scope, page);
                if !result.photos.iter().any(|photo| photo.id == photo_id) {
                    return Err(invalid_page());
                }
                registry.photo_source(&scope, id).ok_or_else(invalid_page)
            };
            // The current contact-specific photo may not occur in public history.
            let mut source = match cursor {
                None => media::peer_avatar(peer, id, true),
                Some(_) => match registry.photo_source(&scope, id) {
                    Some(source) => source,
                    None => refresh().await?,
                },
            };
            for attempt in 0..=1 {
                active(&tg, &handles).await?;
                let path = tg
                    .cache_dir_for(&handles.slot)
                    .join("avatars")
                    .join(format!(
                        "{peer_id}_{id}_full_{}x{}.jpg",
                        source.width, source.height
                    ));
                if !media::cached_image_matches(&path, &source).await {
                    if let Err(error) =
                        media::fetch_for_account(&tg, &handles, &source, &path).await
                    {
                        if attempt == 0
                            && cursor.is_some()
                            && media::is_file_reference_error(&error)
                        {
                            source = refresh().await?;
                            continue;
                        }
                        return Err(error);
                    }
                }
                return Ok(path.to_string_lossy().into_owned());
            }
            Err(invalid_page())
        })
        .await?;
    active(&tg, &handles).await?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(id: i64) -> tl::enums::Photo {
        tl::enums::Photo::Photo(tl::types::Photo {
            has_stickers: false,
            id,
            access_hash: 123456789,
            file_reference: vec![1, 2, 3],
            date: 1_700_000_000,
            sizes: [160, 640, 1280]
                .into_iter()
                .map(|w| {
                    tl::enums::PhotoSize::Size(tl::types::PhotoSize {
                        r#type: "x".into(),
                        w,
                        h: w,
                        size: 2 * w,
                    })
                })
                .collect(),
            video_sizes: None,
            dc_id: 2,
        })
    }

    fn edit(chat_id: i64, id: i32, photo_id: i64) -> tl::enums::Message {
        tl::enums::Message::Service(tl::types::MessageService {
            out: false,
            mentioned: false,
            media_unread: false,
            reactions_are_possible: false,
            silent: false,
            post: false,
            legacy: false,
            id,
            from_id: None,
            peer_id: tl::enums::Peer::Chat(tl::types::PeerChat { chat_id }),
            saved_peer_id: None,
            reply_to: None,
            date: 1_710_000_000,
            action: tl::enums::MessageAction::ChatEditPhoto(
                tl::types::MessageActionChatEditPhoto {
                    photo: photo(photo_id),
                },
            ),
            reactions: None,
            ttl_period: None,
        })
    }

    fn scope() -> Scope {
        Scope {
            slot: "123".into(),
            generation: 1,
            peer: 7,
        }
    }

    #[test]
    fn photos_use_largest_size_preserve_64_bit_ids_and_skip_duplicate_entries() {
        let registry = ProfileMedia::default();
        let scope = scope();
        let result = registry.remember_photos(
            &scope,
            user_page(0, vec![photo(i64::MAX), photo(i64::MAX)], Some(4)).unwrap(),
        );
        assert_eq!(result.next_cursor, Some(2));
        assert_eq!(result.photos.len(), 1);
        assert_eq!(result.photos[0].id, i64::MAX.to_string());
        assert_eq!(result.photos[0].date, Some(1_700_000_000));
        assert_eq!(registry.photo_source(&scope, i64::MAX).unwrap().width, 1280);
        let data = serde_json::to_value(&result).unwrap();
        assert_eq!(data["photos"][0].as_object().unwrap().len(), 2);
        assert_eq!(data["nextCursor"], 2);
        assert!(!data.to_string().contains("123456789"));
    }

    #[test]
    fn chat_photos_use_the_service_date_and_only_matching_dialogs() {
        let scope = Scope {
            peer: -42,
            ..scope()
        };
        let registry = ProfileMedia::default();
        let messages = vec![edit(42, 555, 67), edit(91, 551, 89)];
        let result = registry.remember_photos(&scope, chat_page(-42, 0, messages, Some(8)));
        assert_eq!(result.photos.len(), 1);
        assert_eq!(result.photos[0].date, Some(1_710_000_000));
        assert_eq!(result.next_cursor, Some(551));
        assert!(registry.photo_source(&scope, 89).is_none());
        assert!(registry.photo_source(&scope, 67).is_some());
        assert_eq!(
            chat_page(-42, 555, vec![edit(42, 555, 67)], Some(8)).next,
            None
        );
    }

    #[test]
    fn no_progress_on_empty_or_overflowing_photo_pages() {
        assert!(user_page(i32::MAX, vec![photo(2)], Some(7)).is_err());
        assert_eq!(user_page(1, vec![], Some(7)).unwrap().next, None);
        assert_eq!(user_page(2, vec![photo(2)], Some(3)).unwrap().next, None);
        assert_eq!(chat_page(-42, 0, vec![], Some(7)).next, None);
        assert_eq!(
            chat_page(-42, 556, vec![edit(42, 555, 67)], Some(8)).next,
            Some(555)
        );
    }

    #[test]
    fn photo_references_are_bounded_and_scoped_to_peer_slot_and_generation() {
        let registry = ProfileMedia::default();
        let initial = scope();
        for id in 1..=(MAX_REFERENCES as i64 + 1) {
            registry.remember_photos(&initial, user_page(0, vec![photo(id)], None).unwrap());
        }
        assert!(registry.photo_source(&initial, 1).is_none());
        assert!(registry.photo_source(&initial, 2).is_some());
        let other = Scope {
            generation: 2,
            ..scope()
        };
        assert!(registry.photo_source(&other, 2).is_none());
        assert!(registry
            .photo_source(&Scope { peer: 8, ..scope() }, 2)
            .is_none());
        assert!(registry
            .photo_source(
                &Scope {
                    slot: "789".into(),
                    ..scope()
                },
                2
            )
            .is_none());
        registry.remember_photos(&other, user_page(0, vec![photo(7)], None).unwrap());
        assert!(registry.photo_source(&initial, 2).is_none());
    }

    #[test]
    fn delayed_photo_page_cannot_restore_references_after_slot_retirement() {
        let registry = ProfileMedia::default();
        let old = scope();
        let retired_id = 17;
        registry.remember_photos(&old, user_page(0, vec![photo(retired_id)], None).unwrap());
        registry.forget_slot(&old.slot, old.generation + 1);
        assert!(registry.photo_source(&old, retired_id).is_none());

        let delayed = registry.remember_photos(&old, user_page(0, vec![photo(18)], None).unwrap());
        assert!(delayed.photos.is_empty());
        assert!(registry.photo_source(&old, 18).is_none());

        let current = Scope {
            generation: old.generation + 1,
            ..old.clone()
        };
        let fresh =
            registry.remember_photos(&current, user_page(0, vec![photo(19)], None).unwrap());
        assert_eq!(fresh.photos.len(), 1);
        assert!(registry.photo_source(&current, 19).is_some());
    }
}

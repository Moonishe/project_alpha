use super::*;

pub(super) fn scope() -> Scope {
    Scope {
        slot: "a".into(),
        generation: 4,
        peer: 42,
    }
}

pub(super) fn song(id: i64) -> tl::types::Document {
    tl::types::Document {
        id,
        dc_id: 2,
        access_hash: 12345,
        file_reference: vec![17, 22, 45],
        date: 1,
        mime_type: "audio/mpeg".into(),
        size: 2_097_190,
        video_thumbs: None,
        thumbs: Some(vec![
            tl::types::PhotoSize {
                r#type: "m".into(),
                w: 300,
                h: 300,
                size: 4_000,
            }
            .into(),
        ]),
        attributes: vec![
            tl::types::DocumentAttributeAudio {
                voice: false,
                duration: 181,
                title: Some("  Свет  ".into()),
                performer: Some("Июнь".into()),
                waveform: None,
            }
            .into(),
        ],
    }
}

fn music(docs: Vec<tl::enums::Document>, count: i32) -> tl::enums::users::SavedMusic {
    tl::types::users::SavedMusic {
        documents: docs,
        count,
    }
    .into()
}

#[test]
fn page_advances_over_hidden_unavailable_and_voice_documents() {
    let registry = ProfileMedia::default();
    let mut voice = song(2);
    if let tl::enums::DocumentAttribute::Audio(attr) = &mut voice.attributes[0] {
        attr.voice = true;
    }
    let response = music(
        vec![
            tl::types::DocumentEmpty { id: 1 }.into(),
            voice.into(),
            song(i64::MAX).into(),
        ],
        16,
    );
    let page = music_page(&registry, &scope(), 5, response).unwrap();
    assert_eq!(page.next_offset, Some(8));
    assert_eq!(page.tracks.len(), 1);
    let track = &page.tracks[0];
    assert_eq!(track.id, i64::MAX.to_string());
    assert_eq!(track.position, 7);
    assert_eq!(track.title, "Свет");
    assert_eq!(track.artist.as_deref(), Some("Июнь"));
    assert_eq!(track.duration, 181);
    assert_eq!(track.cover.as_ref(), Some(&track.id));
    assert!(registry.get(&scope(), 2).is_none());
    let json = serde_json::to_string(&page).unwrap();
    for name in [
        "accessHash",
        "access_hash",
        "fileReference",
        "file_reference",
        "12345",
        "dcId",
    ] {
        assert!(!json.contains(name));
    }
}

#[test]
fn forget_slot_clears_old_references_and_rejects_late_generation() {
    let registry = ProfileMedia::default();
    let old = scope();
    let other = Scope {
        slot: "b".into(),
        generation: old.generation,
        peer: old.peer,
    };

    let old_doc = song(100).into();
    let other_doc = song(200).into();
    assert!(registry.track(&old, &old_doc, 0).is_some());
    assert!(registry.track(&other, &other_doc, 0).is_some());
    assert!(registry.get(&old, 100).is_some());
    assert!(registry.get(&other, 200).is_some());

    registry.forget_slot(&old.slot, old.generation + 1);
    assert!(registry.get(&old, 100).is_none());
    assert!(registry.get(&other, 200).is_some());

    // A delayed response from the retired generation cannot repopulate it.
    assert!(registry.track(&old, &song(300).into(), 0).is_some());
    assert!(registry.get(&old, 300).is_none());

    let fresh = Scope {
        slot: old.slot.clone(),
        generation: old.generation + 1,
        peer: old.peer,
    };
    assert!(registry.track(&fresh, &song(400).into(), 0).is_some());
    assert!(registry.get(&fresh, 400).is_some());
}

#[test]
fn empty_and_not_modified_music_cannot_loop_or_erase_a_cached_page() {
    let reg = ProfileMedia::default();
    let empty = music_page(&reg, &scope(), 3, music(vec![], 200)).unwrap();
    assert_eq!(empty.next_offset, None);
    let same = tl::types::users::SavedMusicNotModified { count: 1 }.into();
    assert!(music_page(&reg, &scope(), 0, same).is_err());
    assert!(music_page(&reg, &scope(), i32::MAX, music(vec![song(44).into()], 1)).is_err());
}

#[test]
fn title_falls_back_to_basename_without_local_path_and_rejects_non_audio() {
    let registry = ProfileMedia::default();
    let mut d = song(-100);
    if let tl::enums::DocumentAttribute::Audio(a) = &mut d.attributes[0] {
        a.title = Some("   ".into());
        a.performer = None;
        a.duration = -1;
    }
    d.attributes.push(
        tl::types::DocumentAttributeFilename {
            file_name: r"C:\Music\track.v2.mp3".into(),
        }
        .into(),
    );
    d.thumbs = None;
    let t = registry.track(&scope(), &d.clone().into(), 0).unwrap();
    assert_eq!(
        (t.title.as_str(), t.duration, t.artist, t.cover),
        ("track.v2", 0, None, None)
    );
    d.mime_type = "text/html".into();
    assert!(registry.track(&scope(), &d.into(), 0).is_none());
}

#[test]
fn references_are_bounded_and_account_peer_and_generation_scoped() {
    let reg = ProfileMedia::default();
    let a = scope();
    let b = Scope {
        slot: "b".into(),
        ..scope()
    };
    let other = Scope {
        peer: 98,
        ..scope()
    };
    let after = Scope {
        generation: 5,
        ..scope()
    };
    reg.track(&a, &song(45).into(), 0).unwrap();
    assert!(
        reg.get(&b, 45).is_none() && reg.get(&other, 45).is_none() && reg.get(&after, 45).is_none()
    );
    reg.track(&b, &song(45).into(), 0).unwrap();
    reg.track(&after, &song(32).into(), 0).unwrap();
    assert!(reg.get(&a, 45).is_none() && reg.get(&b, 45).is_some());
    for id in 1000..=1000 + MAX_REFERENCES as i64 {
        reg.track(&after, &song(id).into(), 0).unwrap();
    }
    assert!(reg.get(&b, 45).is_none());
    assert_eq!(reg.entries.lock().len(), MAX_REFERENCES);
}

pub(super) fn ordinary() -> tl::types::SavedStarGift {
    let mut sticker = song(2471);
    sticker.mime_type = "application/x-tgsticker".into();
    sticker.attributes.clear();
    tl::types::SavedStarGift {
        name_hidden: false,
        unsaved: false,
        refunded: false,
        can_upgrade: false,
        pinned_to_top: false,
        upgrade_separate: false,
        from_id: Some(tl::types::PeerChat { chat_id: 7 }.into()),
        date: 42,
        gift: tl::types::StarGift {
            limited: false,
            sold_out: false,
            birthday: false,
            require_premium: false,
            limited_per_user: false,
            peer_color_available: false,
            auction: false,
            id: 15,
            sticker: sticker.into(),
            stars: 25,
            availability_remains: None,
            availability_total: None,
            availability_resale: None,
            convert_stars: 20,
            first_sale_date: None,
            last_sale_date: None,
            upgrade_stars: None,
            resell_min_stars: None,
            title: Some("Лилия".into()),
            released_by: None,
            per_user_total: None,
            per_user_remains: None,
            locked_until_date: None,
            auction_slug: None,
            gifts_per_round: None,
            auction_start_date: None,
            upgrade_variants: None,
            background: None,
        }
        .into(),
        message: Some(
            tl::types::TextWithEntities {
                text: "PRIVATE".into(),
                entities: vec![],
            }
            .into(),
        ),
        msg_id: None,
        saved_id: None,
        convert_stars: None,
        upgrade_stars: None,
        can_export_at: None,
        transfer_stars: None,
        can_transfer_at: None,
        can_resell_at: None,
        collection_id: None,
        prepaid_upgrade_hash: None,
        drop_original_details_stars: None,
        gift_num: None,
        can_craft_at: None,
    }
}

pub(super) fn gifts(
    rows: Vec<tl::types::SavedStarGift>,
    next: Option<&str>,
) -> tl::types::payments::SavedStarGifts {
    tl::types::payments::SavedStarGifts {
        count: rows.len() as i32,
        chat_notifications_enabled: None,
        gifts: rows.into_iter().map(Into::into).collect(),
        next_offset: next.map(String::from),
        users: vec![],
        chats: vec![
            tl::types::Chat {
                creator: false,
                left: false,
                deactivated: false,
                call_active: false,
                call_not_empty: false,
                noforwards: false,
                id: 7,
                title: "Скрытая группа".into(),
                photo: tl::enums::ChatPhoto::Empty,
                participants_count: 10,
                date: 1,
                version: 1,
                migrated_to: None,
                admin_rights: None,
                default_banned_rights: None,
            }
            .into(),
        ],
    }
}

#[test]
fn gifts_hide_refunds_unsaved_senders_and_text_even_when_server_includes_them() {
    let reg = ProfileMedia::default();
    let hidden = tl::types::SavedStarGift {
        name_hidden: true,
        ..ordinary()
    };
    let page = gift_page(
        &reg,
        &scope(),
        Arc::new(GiftQuery::default()),
        &gifts(
            vec![
                hidden,
                tl::types::SavedStarGift {
                    unsaved: true,
                    ..ordinary()
                },
                tl::types::SavedStarGift {
                    refunded: true,
                    ..ordinary()
                },
            ],
            None,
        ),
    );
    assert_eq!(page.total, 1);
    assert_eq!(page.gifts.len(), 1);
    let g = &page.gifts[0];
    assert!(g.anonymous && g.sender.is_none() && g.sender_id.is_none());
    assert_eq!(g.stars.as_deref(), Some("25"));
    assert_eq!(reg.get(&scope(), 2471).unwrap().image.unwrap().ext, "webp");
    let json = serde_json::to_string(&page).unwrap();
    assert!(!json.contains("PRIVATE") && !json.contains("Скрытая группа"));
}

#[test]
fn gift_links_filter_hidden_unavailable_and_unrelated_senders_before_caching() {
    for (from_id, hidden, expected) in [
        (ordinary().from_id, true, None),
        (None, false, None),
        (Some(tl::types::PeerUser { user_id: 7 }.into()), false, None),
        (
            Some(tl::types::PeerChannel { channel_id: 7 }.into()),
            false,
            None,
        ),
        (ordinary().from_id, false, Some(-7)),
    ] {
        let receipt = tl::types::SavedStarGift {
            from_id,
            name_hidden: hidden,
            ..ordinary()
        };
        let mut raw = gifts(vec![receipt], None);
        let page = gift_page(
            &ProfileMedia::default(),
            &scope(),
            Arc::new(GiftQuery::default()),
            &raw,
        );
        assert_eq!(page.gifts[0].sender_id, expected);
        assert_eq!(page.gifts[0].sender.is_some(), expected.is_some());
        let linked = retain_gift_senders(&mut raw, &page);
        assert_eq!(linked, expected.into_iter().collect());
        assert_eq!(raw.chats.len(), linked.len());
        assert!(raw.users.is_empty());
    }
}

#[test]
fn duplicate_catalogue_gifts_keep_receipts_and_repeated_cursor_stops() {
    let reg = ProfileMedia::default();
    let page = gift_page(
        &reg,
        &scope(),
        Arc::new(GiftQuery {
            offset: "k".into(),
            ..Default::default()
        }),
        &gifts(
            vec![
                ordinary(),
                ordinary(),
                tl::types::SavedStarGift {
                    pinned_to_top: true,
                    saved_id: Some(i64::MAX),
                    ..ordinary()
                },
            ],
            Some("k"),
        ),
    );
    assert_eq!(page.gifts.len(), 3);
    assert_eq!(page.next_offset, None);
    assert!(!page.gifts[2].pinned);
    assert_eq!(page.gifts[2].key, format!("s{}", i64::MAX));
    assert_eq!(page.gifts[0].sender.as_deref(), Some("Скрытая группа"));
    assert_eq!(page.gifts[0].sender_id, Some(-7));
    assert_ne!(page.gifts[0].key, page.gifts[1].key);
}

fn collectible() -> tl::types::StarGiftUnique {
    let mut model = song(789);
    model.mime_type = "image/webp".into();
    model.attributes.clear();
    tl::types::StarGiftUnique {
        require_premium: false,
        resale_ton_only: false,
        theme_available: true,
        burned: false,
        crafted: false,
        id: 44,
        gift_id: 443,
        title: "Lunar Lamp".into(),
        slug: "LunarLamp-501".into(),
        num: 501,
        owner_id: None,
        owner_name: Some("PRIVATE".into()),
        owner_address: None,
        attributes: vec![
            tl::types::StarGiftAttributeModel {
                crafted: false,
                name: "Ice".into(),
                document: model.into(),
                rarity: tl::enums::StarGiftAttributeRarity::Rare,
            }
            .into(),
            tl::types::StarGiftAttributePattern {
                name: "Moon".into(),
                document: tl::types::Document {
                    id: 901,
                    size: 3000,
                    mime_type: "application/x-tgsticker".into(),
                    ..song(901)
                }
                .into(),
                rarity: tl::types::StarGiftAttributeRarity { permille: 17 }.into(),
            }
            .into(),
            tl::types::StarGiftAttributeBackdrop {
                name: "Azure".into(),
                backdrop_id: 3,
                center_color: 0x123456,
                edge_color: 0xabcdef,
                pattern_color: 0x3f6381,
                text_color: 0xc0eaff,
                rarity: tl::enums::StarGiftAttributeRarity::Epic,
            }
            .into(),
        ],
        availability_issued: 505,
        availability_total: 600,
        gift_address: None,
        resell_amount: None,
        released_by: None,
        value_amount: None,
        value_currency: None,
        value_usd_amount: None,
        theme_peer: None,
        peer_color: None,
        host_id: None,
        offer_min_stars: None,
        craft_chance_permille: None,
    }
}

#[test]
fn collectible_uses_model_artwork_and_telegram_backdrop_and_filters_burned_items() {
    let mut unique = collectible();
    let item = tl::types::SavedStarGift {
        gift: unique.clone().into(),
        ..ordinary()
    };
    unique.burned = true;
    let burned = tl::types::SavedStarGift {
        gift: unique.into(),
        ..ordinary()
    };
    let page = gift_page(
        &ProfileMedia::default(),
        &scope(),
        Arc::new(GiftQuery::default()),
        &gifts(vec![item, burned], Some("opaque+cursor")),
    );
    assert_eq!(page.next_offset.as_deref(), Some("opaque+cursor"));
    assert_eq!(page.gifts.len(), 1);
    let gift = &page.gifts[0];
    assert_eq!(gift.artwork.as_deref(), Some("789"));
    assert_eq!(gift.number, Some(501));
    assert_eq!(gift.model.as_deref(), Some("Ice"));
    assert_eq!(gift.backdrop.as_deref(), Some("Azure"));
    assert_eq!(gift.center.as_deref(), Some("#123456"));
    assert_eq!(gift.edge.as_deref(), Some("#abcdef"));
    assert_eq!(gift.pattern.as_deref(), Some("901"));
    assert_eq!(gift.pattern_animation.as_deref(), Some("tgs"));
    assert_eq!(gift.pattern_color.as_deref(), Some("#3f6381"));
    assert_eq!(gift.text_color.as_deref(), Some("#c0eaff"));
    assert!(matches!(gift.model_rarity, Some(ProfileRarity::Rare)));
    assert!(matches!(
        gift.symbol_rarity,
        Some(ProfileRarity::Permille(17))
    ));
    assert!(matches!(gift.backdrop_rarity, Some(ProfileRarity::Epic)));
    assert_eq!((gift.issued, gift.supply), (Some(505), Some(600)));
    assert!(!serde_json::to_string(gift).unwrap().contains("PRIVATE"));
}

#[test]
fn pin_only_promotes_a_collectible_in_the_default_view() {
    let rows = vec![
        ordinary(),
        tl::types::SavedStarGift {
            gift: collectible().into(),
            pinned_to_top: true,
            ..ordinary()
        },
    ];
    for (collection_id, by_value, pinned) in
        [(None, false, 0), (None, true, 1), (Some(9), false, 1)]
    {
        let page = gift_page(
            &ProfileMedia::default(),
            &scope(),
            Arc::new(GiftQuery {
                collection_id,
                by_value,
                offset: String::new(),
            }),
            &gifts(rows.clone(), None),
        );
        assert!(page.gifts[pinned].pinned);
        assert_eq!(page.gifts[pinned].number, Some(501));
    }
}

#[test]
fn only_populated_named_collections_reach_the_view() {
    let make = |id, name: &str, count| {
        tl::types::StarGiftCollection {
            collection_id: id,
            title: name.to_owned(),
            gifts_count: count,
            hash: 1337,
            icon: None,
        }
        .into()
    };
    let registry = ProfileMedia::default();
    let result = gift_collections(
        &registry,
        &scope(),
        tl::types::payments::StarGiftCollections {
            collections: vec![
                make(4, "  Фиолетовые  ", 3),
                make(4, "Дубль", 8),
                make(3, "Пусто", 0),
                make(5, "   ", 1),
                make(0, "Все", 2),
            ],
        }
        .into(),
    )
    .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(
        (result[0].id, result[0].count, result[0].title.as_str()),
        (4, 3, "Фиолетовые")
    );
    assert_eq!(result[0].icon, None);
    assert!(
        gift_collections(
            &registry,
            &scope(),
            tl::enums::payments::StarGiftCollections::NotModified
        )
        .is_err()
    );
}

#[test]
fn rarity_preserves_sub_percent_and_special_values() {
    let r = |permille| rarity(&tl::types::StarGiftAttributeRarity { permille }.into());
    assert!(r(-1).is_none() && r(1001).is_none());
    assert!(matches!(r(0), Some(ProfileRarity::Permille(0))));
    assert!(matches!(r(1000), Some(ProfileRarity::Permille(1000))));
    assert!(matches!(
        rarity(&tl::enums::StarGiftAttributeRarity::Legendary),
        Some(ProfileRarity::Legendary)
    ));
}

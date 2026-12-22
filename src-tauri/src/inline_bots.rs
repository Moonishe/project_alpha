//! Inline results stay bound to the account generation, bot and destination.
//! Only the send RPC is fallible after a user picks a result: a missing echo
//! is represented by the same pending receipt used by the other send paths.
use crate::{
    actions, chats,
    download::CancelToken,
    error::UiError,
    media,
    tg::{Handles, Telegram},
};
use grammers_client::{message::InputMessage, tl};
use grammers_session::{Session, types::PeerInfo};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use ts_rs::TS;

const MAX_PAGES: usize = 48;
const RESULT_TTL: Duration = Duration::from_secs(300);
const MAX_MEDIA: usize = 8 * 1024 * 1024;
static INLINE_CACHE_EPOCH: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InlineBotSwitch {
    pub text: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InlineBotResult {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub description: String,
    pub url: Option<String>,
    pub has_thumb: bool,
    pub animated: bool,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InlineBotPage {
    // Telegram query IDs are opaque 64-bit tokens, never JS numbers.
    pub query_id: String,
    pub next_offset: Option<String>,
    pub gallery: bool,
    pub switch_pm: Option<InlineBotSwitch>,
    pub switch_webview: Option<InlineBotSwitch>,
    pub results: Vec<InlineBotResult>,
}

#[derive(Clone)]
struct Bot {
    input: tl::enums::InputUser,
    id: i64,
    expires: Instant,
}
#[derive(Clone)]
struct Page {
    slot: String,
    generation: u64,
    peer_id: i64,
    username: String,
    query: String,
    offset: String,
    page: InlineBotPage,
    raw: Vec<tl::enums::BotInlineResult>,
    expires: Instant,
    usable: Instant,
}
struct Lane {
    sequence: u32,
    token: Arc<CancelToken>,
    touched: Instant,
}
#[derive(Default)]
struct State {
    bots: HashMap<(String, u64, String), Bot>,
    pages: Vec<Page>,
    lanes: HashMap<(String, u64, String), Lane>,
}
fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Mutex::default)
}

/// Retires every cached bot, result page and in-flight query lane for a slot.
pub(crate) fn forget_slot(slot: &str) {
    let mut state = state().lock().unwrap_or_else(|p| p.into_inner());
    state
        .bots
        .retain(|(cached_slot, _, _), _| cached_slot != slot);
    state.pages.retain(|page| page.slot != slot);
    state.lanes.retain(|(cached_slot, _, _), lane| {
        if cached_slot == slot {
            lane.token.cancel();
            false
        } else {
            true
        }
    });
}

/// Releases idle cached inline-bot pages and bot lookups during memory trims.
pub(crate) fn clear_cache() {
    INLINE_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
    let mut state = state().lock().unwrap_or_else(|p| p.into_inner());
    state.lanes.retain(|_, v| v.touched.elapsed() < RESULT_TTL);
    state.lanes.shrink_to_fit();
    state.bots.clear();
    state.bots.shrink_to_fit();
    state.pages.clear();
    state.pages.shrink_to_fit();
}

fn account_gone() -> UiError {
    UiError::new("ACCOUNT_GONE", "the account was logged out")
}

fn publish_at_epoch<T>(expected: u64, observed: u64, publish: impl FnOnce() -> T) -> Option<T> {
    (expected == observed).then(publish)
}

fn cache_bot(
    tg: &Telegram,
    handles: &Handles,
    name: &str,
    cache_epoch: u64,
    bot: Bot,
) -> Result<(), UiError> {
    tg.slot_generation_guard(&handles.slot, handles.generation)
        .run_if_current(|| {
            let mut state = state().lock().unwrap_or_else(|p| p.into_inner());
            publish_at_epoch(
                cache_epoch,
                INLINE_CACHE_EPOCH.load(Ordering::Acquire),
                || {
                    state.bots.retain(|_, b| b.expires > Instant::now());
                    if state.bots.len() >= 64 {
                        state.bots.clear();
                    }
                    state.bots.insert(
                        (handles.slot.clone(), handles.generation, name.to_owned()),
                        bot,
                    );
                },
            )
        })
        .ok_or_else(account_gone)?;
    Ok(())
}

fn cache_page(
    tg: &Telegram,
    handles: &Handles,
    cache_epoch: u64,
    page: Page,
) -> Result<(), UiError> {
    let now = Instant::now();
    tg.slot_generation_guard(&handles.slot, handles.generation)
        .run_if_current(|| {
            let mut state = state().lock().unwrap_or_else(|p| p.into_inner());
            publish_at_epoch(
                cache_epoch,
                INLINE_CACHE_EPOCH.load(Ordering::Acquire),
                || {
                    state.pages.retain(|p| p.usable > now);
                    if state.pages.len() >= MAX_PAGES {
                        state.pages.remove(0);
                    }
                    state.pages.push(page);
                },
            )
        })
        .ok_or_else(account_gone)?;
    Ok(())
}
fn invalid(message: &str) -> UiError {
    UiError::new("INLINE_INVALID", message)
}
fn current(tg: &Telegram, handles: &Handles) -> Result<(), UiError> {
    if !tg.settings.network_allowed() {
        return Err(UiError::new(
            "NETWORK_BLOCKED",
            "Сеть отключена настройками безопасности",
        ));
    }
    media::ensure_account_current(tg, &handles.slot, handles.generation)?;
    tg.ensure_send_current(handles)
}
fn username(raw: &str) -> Result<String, UiError> {
    let value = raw.trim_start_matches('@');
    if !(3..=32).contains(&value.len())
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(invalid("Некорректное имя inline-бота"));
    }
    Ok(value.to_ascii_lowercase())
}
fn lane_token(
    tg: &Telegram,
    slot: &str,
    generation: u64,
    key: &str,
    sequence: u32,
) -> Result<Arc<CancelToken>, UiError> {
    if key.is_empty() || key.len() > 96 {
        return Err(invalid("Некорректный запрос"));
    }
    tg.slot_generation_guard(slot, generation)
        .run_if_current(|| {
            let mut state = state().lock().unwrap_or_else(|p| p.into_inner());
            state.lanes.retain(|_, v| {
                let keep = v.touched.elapsed() < RESULT_TTL;
                if !keep {
                    v.token.cancel();
                }
                keep
            });
            let lane = (slot.to_owned(), generation, key.to_owned());
            if state
                .lanes
                .get(&lane)
                .is_some_and(|v| v.sequence >= sequence)
            {
                return Err(crate::download::cancelled_error());
            }
            if state.lanes.len() >= 64 && !state.lanes.contains_key(&lane) {
                return Err(invalid("Слишком много активных запросов"));
            }
            let token = Arc::new(CancelToken::new());
            if let Some(old) = state.lanes.insert(
                lane,
                Lane {
                    sequence,
                    token: token.clone(),
                    touched: Instant::now(),
                },
            ) {
                old.token.cancel();
            }
            Ok(token)
        })
        .ok_or_else(account_gone)?
}

async fn resolve_bot(
    tg: &Telegram,
    handles: &Handles,
    name: &str,
    cache_epoch: u64,
) -> Result<Bot, UiError> {
    let key = (handles.slot.clone(), handles.generation, name.to_owned());
    if let Some(bot) = state()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .bots
        .get(&key)
        .filter(|b| b.expires > Instant::now())
        .cloned()
    {
        return Ok(bot);
    }
    let tl::enums::contacts::ResolvedPeer::Peer(found) = handles
        .client
        .invoke(&tl::functions::contacts::ResolveUsername {
            username: name.to_owned(),
            referer: None,
        })
        .await?;
    current(tg, handles)?;
    let id = match &found.peer {
        tl::enums::Peer::User(user) => user.user_id,
        _ => return Err(invalid("Это не inline-бот")),
    };
    let user = found
        .users
        .iter()
        .find_map(|u| match u {
            tl::enums::User::User(u) if u.id == id => Some(u),
            _ => None,
        })
        .ok_or_else(|| invalid("Бот не найден"))?;
    if !user.bot || user.deleted || user.bot_inline_placeholder.is_none() {
        return Err(UiError::new(
            "INLINE_BOT_REQUIRED",
            "Этот бот не поддерживает inline-поиск",
        ));
    }
    let bot = Bot {
        input: tl::types::InputUser {
            user_id: id,
            access_hash: user
                .access_hash
                .ok_or_else(|| invalid("У бота нет access hash"))?,
        }
        .into(),
        id,
        expires: Instant::now() + RESULT_TTL,
    };
    let mut peers: Vec<_> = found.users.into_iter().map(PeerInfo::from).collect();
    peers.extend(found.chats.into_iter().map(PeerInfo::from));
    handles
        .session
        .cache_peers(peers)
        .await
        .map_err(UiError::internal)?;
    current(tg, handles)?;
    cache_bot(tg, handles, &name, cache_epoch, bot.clone())?;
    Ok(bot)
}

enum Source {
    Telegram(media::ImageSource),
    Web(tl::enums::WebDocument, &'static str),
}
fn web_source(web: &tl::enums::WebDocument, animated: bool) -> Option<Source> {
    let (mime, size, attrs) = match web {
        tl::enums::WebDocument::Document(w) => (&w.mime_type, w.size, &w.attributes),
        tl::enums::WebDocument::NoProxy(w) => (&w.mime_type, w.size, &w.attributes),
    };
    let needs_exact_size = matches!(web, tl::enums::WebDocument::Document(_));
    // Direct CDNs can return a smaller/transcoded variant than the advertised
    // document. Bound their response bytes when fetching, not this size hint.
    if size < 0
        || (size == 0 && needs_exact_size)
        || (needs_exact_size && size as usize > MAX_MEDIA)
    {
        return None;
    }
    let normalized_mime = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let ext = match normalized_mime.as_str() {
        "image/jpeg" if !animated => "jpg",
        "image/png" if !animated => "png",
        "image/webp" if !animated => "webp",
        "video/mp4" if animated => "mp4",
        "video/webm" if animated => "webm",
        _ => return None,
    };
    if animated
        && (!attrs.iter().any(|a| matches!(a, tl::enums::DocumentAttribute::Video(v) if v.w > 0 && v.w <= 1024 && v.h > 0 && v.h <= 1024 && v.duration.is_finite() && v.duration > 0.0 && v.duration <= 30.0))
            || (ext == "webm" && needs_exact_size && size > 1024 * 1024))
    {
        return None;
    }
    Some(Source::Web(web.clone(), ext))
}
fn source(result: &tl::enums::BotInlineResult, animated: bool) -> Option<Source> {
    match result {
        tl::enums::BotInlineResult::BotInlineMediaResult(r) => {
            if let Some(tl::enums::Document::Document(d)) = &r.document {
                if let Some(source) = if animated {
                    media::picker_animation(d)
                } else {
                    media::document_thumb(d)
                } {
                    return Some(Source::Telegram(source));
                }
            }
            if !animated {
                if let Some(tl::enums::Photo::Photo(p)) = &r.photo {
                    return media::photo_source(p, 320).map(Source::Telegram);
                }
            }
            None
        }
        tl::enums::BotInlineResult::Result(r) => {
            if animated {
                r.content.as_ref().and_then(|w| web_source(w, true))
            } else {
                r.thumb
                    .as_ref()
                    .and_then(|w| web_source(w, false))
                    .or_else(|| r.content.as_ref().and_then(|w| web_source(w, false)))
            }
        }
    }
}
fn dimensions(result: &tl::enums::BotInlineResult) -> (i32, i32) {
    if let Some(Source::Telegram(s)) = source(result, false) {
        return (s.width, s.height);
    }
    let attrs = match result {
        tl::enums::BotInlineResult::Result(r) => {
            r.content.as_ref().or(r.thumb.as_ref()).map(|w| match w {
                tl::enums::WebDocument::Document(w) => &w.attributes,
                tl::enums::WebDocument::NoProxy(w) => &w.attributes,
            })
        }
        tl::enums::BotInlineResult::BotInlineMediaResult(r) => {
            r.document.as_ref().and_then(|d| match d {
                tl::enums::Document::Document(d) => Some(&d.attributes),
                _ => None,
            })
        }
    };
    for a in attrs.into_iter().flatten() {
        match a {
            tl::enums::DocumentAttribute::ImageSize(v) => return (v.w, v.h),
            tl::enums::DocumentAttribute::Video(v) => return (v.w, v.h),
            _ => {}
        }
    }
    (0, 0)
}
fn result_dto(result: &tl::enums::BotInlineResult) -> InlineBotResult {
    let (title, description, url) = match result {
        tl::enums::BotInlineResult::Result(r) => {
            (r.title.clone(), r.description.clone(), r.url.clone())
        }
        tl::enums::BotInlineResult::BotInlineMediaResult(r) => {
            (r.title.clone(), r.description.clone(), None)
        }
    };
    let (width, height) = dimensions(result);
    InlineBotResult {
        id: result.id(),
        kind: result.r#type(),
        title: title.unwrap_or_default(),
        description: description.unwrap_or_default(),
        url,
        has_thumb: source(result, false).is_some(),
        animated: source(result, true).is_some(),
        width,
        height,
    }
}

pub async fn query(
    tg: &Telegram,
    slot: &str,
    bot_username: &str,
    peer_id: i64,
    query: &str,
    offset: &str,
    request_key: &str,
    sequence: u32,
) -> Result<InlineBotPage, UiError> {
    if query.len() > 4096 || offset.len() > 1024 {
        return Err(invalid("Слишком длинный запрос"));
    }
    let name = username(bot_username)?;
    let handles = tg.connected_handles(slot).await?;
    current(tg, &handles)?;
    let cache_epoch = INLINE_CACHE_EPOCH.load(Ordering::Acquire);
    let token = lane_token(tg, slot, handles.generation, request_key, sequence)?;
    let cached = state()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .pages
        .iter()
        .find(|p| {
            p.slot == slot
                && p.generation == handles.generation
                && p.peer_id == peer_id
                && p.username == name
                && p.query == query
                && p.offset == offset
                && p.expires > Instant::now()
        })
        .map(|p| p.page.clone());
    if let Some(page) = cached {
        return Ok(page);
    }
    let work = async {
        let bot = resolve_bot(tg, &handles, &name, cache_epoch).await?;
        let peer = chats::resolve_peer(&handles, peer_id).await?;
        current(tg, &handles)?;
        token.check()?;
        let tl::enums::messages::BotResults::Results(raw) = handles
            .client
            .invoke(&tl::functions::messages::GetInlineBotResults {
                bot: bot.input,
                peer: (&peer).into(),
                geo_point: None,
                query: query.to_owned(),
                offset: offset.to_owned(),
            })
            .await?;
        current(tg, &handles)?;
        token.check()?;
        let page = InlineBotPage {
            query_id: raw.query_id.to_string(),
            next_offset: raw.next_offset.filter(|o| !o.is_empty()),
            gallery: raw.gallery,
            switch_pm: raw
                .switch_pm
                .map(|tl::enums::InlineBotSwitchPm::Pm(v)| InlineBotSwitch {
                    text: v.text,
                    value: v.start_param,
                }),
            switch_webview: raw
                .switch_webview
                .map(|tl::enums::InlineBotWebView::View(v)| InlineBotSwitch {
                    text: v.text,
                    value: v.url,
                }),
            results: raw.results.iter().take(100).map(result_dto).collect(),
        };
        handles
            .session
            .cache_peers(raw.users.into_iter().map(PeerInfo::from).collect())
            .await
            .map_err(UiError::internal)?;
        current(tg, &handles)?;
        token.check()?;
        let now = Instant::now();
        cache_page(
            tg,
            &handles,
            cache_epoch,
            Page {
                slot: slot.to_owned(),
                generation: handles.generation,
                peer_id,
                username: name,
                query: query.to_owned(),
                offset: offset.to_owned(),
                page: page.clone(),
                raw: raw.results.into_iter().take(100).collect(),
                expires: now + Duration::from_secs(raw.cache_time.clamp(0, 60) as u64),
                usable: now + RESULT_TTL,
            },
        )?;
        Ok(page)
    };
    tokio::select! { biased; _ = token.cancelled() => Err(crate::download::cancelled_error()), result = tokio::time::timeout(Duration::from_secs(25), work) => result.map_err(|_| UiError::new("TIMEOUT", "Inline-бот не ответил"))? }
}
pub async fn cancel(tg: &Telegram, slot: &str, key: &str, sequence: u32) -> Result<(), UiError> {
    // Invalidate even when cancellation overtakes its debounced query IPC.
    crate::tg::validate_slot(slot)?;
    match lane_token(tg, slot, tg.lifecycle_gen(slot), key, sequence) {
        Ok(token) => token.cancel(),
        Err(e) if e.code == "CANCELLED" => {}
        Err(e) => return Err(e),
    }
    Ok(())
}
fn cached_result(
    handles: &Handles,
    peer_id: i64,
    query_id: &str,
    result_id: &str,
) -> Result<tl::enums::BotInlineResult, UiError> {
    state()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .pages
        .iter()
        .rev()
        .find(|p| {
            p.slot == handles.slot
                && p.generation == handles.generation
                && p.peer_id == peer_id
                && p.page.query_id == query_id
                && p.usable > Instant::now()
        })
        .and_then(|p| p.raw.iter().find(|r| r.id() == result_id))
        .cloned()
        .ok_or_else(|| UiError::new("INLINE_EXPIRED", "Результат устарел. Повторите поиск"))
}
fn sent_text(raw: &tl::enums::BotInlineResult) -> String {
    match raw.send_message() {
        tl::enums::BotInlineMessage::Text(v) => v.message,
        tl::enums::BotInlineMessage::MediaAuto(v) => v.message,
        tl::enums::BotInlineMessage::MediaWebPage(v) => v.message,
        _ => String::new(),
    }
}
pub async fn send(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    query_id: &str,
    result_id: &str,
    reply_to: Option<i32>,
    silent: bool,
    topic_id: Option<i32>,
    hide_via: bool,
) -> Result<crate::store::chats::MessageRow, UiError> {
    let handles = actions::handles_for_action(tg, Some(slot)).await?;
    current(tg, &handles)?;
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let raw = cached_result(&handles, peer_id, query_id, result_id)?;
    let peer = chats::resolve_peer(&handles, peer_id).await?;
    let random_id = actions::generate_random_id();
    let reply = crate::forum::topic_reply_to(topic_id, reply_to);
    let request = tl::functions::messages::SendInlineBotResult {
        silent,
        background: false,
        clear_draft: false,
        hide_via,
        peer: (&peer).into(),
        reply_to: reply,
        random_id,
        query_id: query_id
            .parse()
            .map_err(|_| invalid("Некорректный query ID"))?,
        id: result_id.to_owned(),
        schedule_date: None,
        send_as: None,
        quick_reply_shortcut: None,
        allow_paid_stars: None,
    };
    current(tg, &handles)?;
    let response = actions::invoke_accepted(
        || handles.client.invoke(&request),
        || actions::schedule_send_offline(tg, &handles),
    )
    .await?;
    let text = sent_text(&raw);
    let topic_reply = topic_id.filter(|id| *id > crate::forum::GENERAL_TOPIC);
    let local_reply_to = reply_to.or(topic_reply);
    let pending = actions::accepted_pending_row(peer_id, random_id, text.clone(), local_reply_to);
    let row = actions::resolve_single_message(
        &handles,
        peer,
        false,
        random_id,
        response,
        InputMessage::new().text(text).reply_to(local_reply_to),
        pending,
    )
    .await;
    // The accepted send remains successful if the slot was closed during echo reconciliation.
    if current(tg, &handles).is_ok() {
        actions::cache_sent_rows(&handles, std::slice::from_ref(&row)).await;
        chats::maybe_mark_read_after_send(
            tg,
            &handles,
            peer_id,
            topic_id,
            Some(row.id),
            reply_to.is_some(),
        )
        .await;
    }
    Ok(row)
}

pub async fn start_pm(
    tg: &Telegram,
    slot: &str,
    bot_username: &str,
    start_param: &str,
) -> Result<i64, UiError> {
    if start_param.len() > 512 {
        return Err(invalid("Слишком длинный параметр бота"));
    }
    let handles = actions::handles_for_action(tg, Some(slot)).await?;
    current(tg, &handles)?;
    let cache_epoch = INLINE_CACHE_EPOCH.load(Ordering::Acquire);
    let bot = resolve_bot(tg, &handles, &username(bot_username)?, cache_epoch).await?;
    let peer = chats::resolve_peer(&handles, bot.id).await?;
    current(tg, &handles)?;
    let request = tl::functions::messages::StartBot {
        bot: bot.input.clone(),
        peer: (&peer).into(),
        random_id: actions::generate_random_id(),
        start_param: start_param.to_owned(),
    };
    actions::invoke_accepted(
        || handles.client.invoke(&request),
        || actions::schedule_send_offline(tg, &handles),
    )
    .await?;
    Ok(bot.id)
}

fn preview_mime_matches(actual: &str, expected: &str) -> bool {
    let media_type = |mime: &str| {
        mime.split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
    };
    let expected = media_type(expected);
    !expected.is_empty() && media_type(actual) == expected
}

fn preview_size_matches(actual: u64, expected: Option<i32>) -> bool {
    actual > 0
        && actual <= MAX_MEDIA as u64
        && expected.is_none_or(|size| size > 0 && actual == size as u64)
}

fn exact_preview_size(web: &tl::enums::WebDocument) -> Option<i32> {
    match web {
        tl::enums::WebDocument::Document(web) => Some(web.size),
        // A direct CDN response may be transcoded, and bots commonly report 0.
        // Its streamed bytes are bounded independently of the advertised size.
        tl::enums::WebDocument::NoProxy(_) => None,
    }
}

fn preview_byte_limit(web: &tl::enums::WebDocument) -> usize {
    let mime = match web {
        tl::enums::WebDocument::Document(web) => &web.mime_type,
        tl::enums::WebDocument::NoProxy(web) => &web.mime_type,
    };
    if preview_mime_matches(mime, "video/webm") {
        1024 * 1024
    } else {
        MAX_MEDIA
    }
}

fn preview_cache_name(query_id: &str, result_id: &str, animated: bool, ext: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    for part in [query_id, result_id] {
        digest.update((part.len() as u64).to_le_bytes());
        digest.update(part.as_bytes());
    }
    digest.update([u8::from(animated)]);
    let hex: String = digest
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("inline-{hex}.{ext}")
}

async fn fetch_web(
    tg: &Telegram,
    handles: &Handles,
    web: &tl::enums::WebDocument,
) -> Result<Vec<u8>, UiError> {
    let mut bytes = Vec::new();
    let byte_limit = preview_byte_limit(web);
    match web {
        tl::enums::WebDocument::Document(w) => loop {
            current(tg, handles)?;
            let tl::enums::upload::WebFile::File(chunk) = handles
                .client
                .invoke(&tl::functions::upload::GetWebFile {
                    location: tl::types::InputWebFileLocation {
                        url: w.url.clone(),
                        access_hash: w.access_hash,
                    }
                    .into(),
                    offset: bytes.len() as i32,
                    limit: 128 * 1024,
                })
                .await?;
            if chunk.size != w.size
                || !preview_mime_matches(&chunk.mime_type, &w.mime_type)
                || chunk.size <= 0
                || chunk.size as usize > MAX_MEDIA
                || bytes.len() + chunk.bytes.len() > chunk.size as usize
            {
                return Err(invalid("Размер или формат превью не совпал"));
            }
            let done =
                chunk.bytes.is_empty() || bytes.len() + chunk.bytes.len() >= chunk.size as usize;
            bytes.extend(chunk.bytes);
            if done {
                break;
            }
        },
        tl::enums::WebDocument::NoProxy(w) => {
            let url = url::Url::parse(&w.url).map_err(|_| invalid("Некорректный URL превью"))?;
            if url.scheme() != "https"
                || !url.username().is_empty()
                || url.password().is_some()
                || url.port_or_known_default() != Some(443)
            {
                return Err(invalid("Небезопасный URL превью"));
            }
            let host = url.host_str().ok_or_else(|| invalid("Нет адреса превью"))?;
            current(tg, handles)?;
            // A remote proxy resolves the destination itself, so it cannot honor
            // the validated address pin. Reject it before any local DNS lookup.
            if crate::net::http_client::has_active_http_proxy(&tg.settings)? {
                return Err(UiError::new(
                    "PROXY_UNSUPPORTED",
                    "Прямые превью inline-ботов недоступны через этот прокси",
                ));
            }
            let app = tg.settings.snapshot();
            let addrs: Vec<_> = crate::net::doh::resolve_host(
                host,
                app.doh_provider,
                &app.custom_doh_url,
                app.ip_strategy,
            )
            .await?
            .into_iter()
            .map(|ip| std::net::SocketAddr::new(ip, 443))
            .collect();
            if addrs.is_empty() || addrs.iter().any(|a| !crate::net::doh::is_public_ip(a.ip())) {
                return Err(invalid("Небезопасный адрес превью"));
            }
            let client = crate::net::http_client::client_for_url_pinned(
                &tg.settings,
                url.as_str(),
                Duration::from_secs(15),
                host,
                &addrs,
            )
            .await?;
            current(tg, handles)?;
            let mut response = client.get(url).send().await.map_err(UiError::internal)?;
            if !response.status().is_success() {
                return Err(invalid("Сервер отклонил превью"));
            }
            let mime = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok());
            if !mime.is_some_and(|mime| preview_mime_matches(mime, &w.mime_type)) {
                return Err(invalid("Формат превью не совпал"));
            }
            if response
                .content_length()
                .is_some_and(|n| n > byte_limit as u64)
            {
                return Err(invalid("Превью слишком большое"));
            }
            while let Some(chunk) = response.chunk().await.map_err(UiError::internal)? {
                current(tg, handles)?;
                if bytes.len() + chunk.len() > byte_limit {
                    return Err(invalid("Превью слишком большое"));
                }
                bytes.extend(chunk);
            }
        }
    }
    if bytes.len() > byte_limit
        || !preview_size_matches(bytes.len() as u64, exact_preview_size(web))
    {
        return Err(invalid("Неполное превью"));
    }
    Ok(bytes)
}
pub async fn result_media(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    query_id: &str,
    result_id: &str,
    animated: bool,
) -> Result<Option<(String, String)>, UiError> {
    let handles = tg.connected_handles(slot).await?;
    current(tg, &handles)?;
    let raw = cached_result(&handles, peer_id, query_id, result_id)?;
    let Some(source) = source(&raw, animated) else {
        return Ok(None);
    };
    let ext = match &source {
        Source::Telegram(s) => s.ext,
        Source::Web(_, ext) => *ext,
    };
    let dir = tg.cache_dir_for(slot).join("picker");
    if let Ok(meta) = tokio::fs::symlink_metadata(&dir).await {
        if crate::tg::is_link(&meta) || !meta.is_dir() {
            return Err(invalid("Некорректная папка превью"));
        }
    }
    let path = dir.join(preview_cache_name(query_id, result_id, animated, ext));
    let exists = match &source {
        Source::Telegram(source) => media::cached_image_matches(&path, source).await,
        Source::Web(web, _) => {
            let expected = exact_preview_size(web);
            tokio::fs::symlink_metadata(&path).await.is_ok_and(|m| {
                !crate::tg::is_link(&m)
                    && m.is_file()
                    && m.len() <= preview_byte_limit(web) as u64
                    && preview_size_matches(m.len(), expected)
            })
        }
    };
    if !exists {
        match source {
            Source::Telegram(source) => {
                media::fetch_for_account(tg, &handles, &source, &path).await?
            }
            Source::Web(web, _) => {
                let bytes =
                    tokio::time::timeout(Duration::from_secs(20), fetch_web(tg, &handles, &web))
                        .await
                        .map_err(|_| UiError::new("TIMEOUT", "Тайм-аут превью"))??;
                current(tg, &handles)?;
                let guard = tg.lock_slot_db(slot).await;
                current(tg, &handles)?;
                let target = path.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _guard = guard;
                    media::commit_image(&target, &bytes, None)
                })
                .await
                .map_err(UiError::internal)??;
                crate::chats::maybe_trim_thumbnails(tg, &handles, &path);
            }
        }
    }
    current(tg, &handles)?;
    Ok(Some((path.to_string_lossy().into_owned(), ext.to_owned())))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn direct_preview_accepts_cdn_mime_casing_and_bounded_size_changes() {
        assert!(preview_mime_matches(
            " Image/JPEG ; charset=binary ",
            "image/jpeg"
        ));
        assert!(!preview_mime_matches("text/html", "image/jpeg"));
        assert!(!preview_mime_matches("", ""));
        assert!(preview_size_matches(1024, None));
        assert!(!preview_size_matches(0, None));
        assert!(!preview_size_matches(MAX_MEDIA as u64 + 1, None));
        assert!(preview_size_matches(1024, Some(1024)));
        assert!(!preview_size_matches(1024, Some(2048)));
        assert!(!preview_size_matches(1024, Some(0)));
    }
    #[test]
    fn direct_preview_source_accepts_unspecified_cdn_size() {
        let mut web = tl::types::WebDocumentNoProxy {
            url: "https://cdn.example/preview.jpg".into(),
            size: 0,
            mime_type: " Image/JPEG ".into(),
            attributes: vec![],
        };
        assert!(web_source(&web.clone().into(), false).is_some());
        web.size = 2048;
        let cdn_variant: tl::enums::WebDocument = web.clone().into();
        assert!(web_source(&cdn_variant, false).is_some());
        assert_eq!(exact_preview_size(&cdn_variant), None);
        assert!(preview_size_matches(1024, exact_preview_size(&cdn_variant)));
        web.size = MAX_MEDIA as i32 + 1;
        let oversized_advertisement: tl::enums::WebDocument = web.clone().into();
        assert!(web_source(&oversized_advertisement, false).is_some());
        assert!(preview_byte_limit(&oversized_advertisement) == MAX_MEDIA);
        assert!(!preview_size_matches(
            MAX_MEDIA as u64 + 1,
            exact_preview_size(&oversized_advertisement)
        ));
        web.size = -1;
        assert!(web_source(&web.clone().into(), false).is_none());
    }
    #[test]
    fn direct_webm_preview_uses_stream_limit_for_noproxy_size() {
        let web: tl::enums::WebDocument = tl::types::WebDocumentNoProxy {
            url: "https://cdn.example/preview.webm".into(),
            size: 2 * 1024 * 1024,
            mime_type: "video/webm".into(),
            attributes: vec![tl::enums::DocumentAttribute::Video(
                tl::types::DocumentAttributeVideo {
                    round_message: false,
                    supports_streaming: false,
                    nosound: false,
                    preload_prefix_size: None,
                    duration: 2.0,
                    w: 320,
                    h: 240,
                    video_start_ts: None,
                    video_codec: None,
                },
            )],
        }
        .into();
        assert!(web_source(&web, true).is_some());
        assert_eq!(preview_byte_limit(&web), 1024 * 1024);
    }
    #[test]
    fn inline_preview_cache_key_is_stable_and_unambiguous() {
        let name = preview_cache_name("ab", "c", false, "jpg");
        assert_eq!(
            name,
            "inline-f25cc2b17df7c35abb4a510312219bfff56f810da38f5a1cc2a4f7310f3b7582.jpg"
        );
        assert_eq!(name, preview_cache_name("ab", "c", false, "jpg"));
        assert_eq!(name.len(), "inline-".len() + 64 + ".jpg".len());
        assert_ne!(name, preview_cache_name("a", "bc", false, "jpg"));
        assert_ne!(name, preview_cache_name("ab", "c", true, "jpg"));
    }
    #[test]
    fn inline_username_validation() {
        assert_eq!(username("@Gif").unwrap(), "gif");
        for bad in ["a", "../bot", "bot name", "бот"] {
            assert!(username(bad).is_err());
        }
    }
    #[test]
    fn inline_cancel_overtakes_stale_queries_but_is_slot_scoped() {
        let dir = std::env::temp_dir().join(format!("alpha-inline-lane-{}", std::process::id()));
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let first = lane_token(&tg, "inline-test-a", 0, "composer", 1).unwrap();
        let other = lane_token(&tg, "inline-test-b", 0, "composer", 1).unwrap();
        let latest = lane_token(&tg, "inline-test-a", 0, "composer", 3).unwrap();
        assert!(first.is_cancelled());
        assert!(!other.is_cancelled());
        assert!(!latest.is_cancelled());
        assert!(lane_token(&tg, "inline-test-a", 0, "composer", 2).is_err());
        assert!(lane_token(&tg, "inline-test-a", 1, "composer", 1).is_err());
    }

    // Serializes tests that mutate global inline cache state and INLINE_CACHE_EPOCH.
    static TEST_CACHE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[tokio::test]
    async fn inline_slot_cleanup_is_scoped_and_blocks_late_cache_writes() {
        let _guard = TEST_CACHE_LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!("alpha-inline-cleanup-{}", std::process::id()));
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        // Keep cache keys unique across parallel test modules while matching
        // the authorized Telegram IDs required by handles_for.
        let slot_a_id = i64::from(std::process::id()) * 1_000 + 201;
        let slot_b_id = slot_a_id + 1;
        let slot_a_name = slot_a_id.to_string();
        let slot_b_name = slot_b_id.to_string();
        let slot_a = tg.test_seed_connected_slot(&slot_a_name, slot_a_id).await;
        let slot_b = tg.test_seed_connected_slot(&slot_b_name, slot_b_id).await;
        let token_a = lane_token(&tg, &slot_a_name, slot_a.generation, "composer", 1).unwrap();
        let token_b = lane_token(&tg, &slot_b_name, slot_b.generation, "composer", 1).unwrap();
        let page = |handles: &Handles| Page {
            slot: handles.slot.clone(),
            generation: handles.generation,
            peer_id: 7,
            username: "gif".into(),
            query: "cats".into(),
            offset: "".into(),
            page: InlineBotPage {
                query_id: handles.slot.clone(),
                next_offset: None,
                gallery: false,
                switch_pm: None,
                switch_webview: None,
                results: Vec::new(),
            },
            raw: Vec::new(),
            expires: Instant::now() + Duration::from_secs(60),
            usable: Instant::now() + RESULT_TTL,
        };
        let cache_epoch = INLINE_CACHE_EPOCH.load(Ordering::Acquire);
        let stale_epoch = cache_epoch.wrapping_add(1);
        cache_page(&tg, &slot_a, stale_epoch, page(&slot_a)).unwrap();
        cache_page(&tg, &slot_a, cache_epoch, page(&slot_a)).unwrap();
        cache_page(&tg, &slot_b, cache_epoch, page(&slot_b)).unwrap();
        let bot = || Bot {
            input: tl::types::InputUser {
                user_id: 7,
                access_hash: 9,
            }
            .into(),
            id: 7,
            expires: Instant::now() + RESULT_TTL,
        };
        cache_bot(&tg, &slot_a, "stale", stale_epoch, bot()).unwrap();
        cache_bot(&tg, &slot_a, "gif", cache_epoch, bot()).unwrap();
        cache_bot(&tg, &slot_b, "gif", cache_epoch, bot()).unwrap();
        {
            let state = state().lock().unwrap();
            assert_eq!(
                state
                    .pages
                    .iter()
                    .filter(|cached| cached.slot == slot_a_name)
                    .count(),
                1
            );
            assert!(!state.bots.contains_key(&(
                slot_a_name.clone(),
                slot_a.generation,
                "stale".to_owned(),
            )));
        }
        tg.bump_lifecycle(&slot_a_name);

        assert!(token_a.is_cancelled());
        assert!(!token_b.is_cancelled());
        {
            let state = state().lock().unwrap();
            assert!(state.pages.iter().all(|cached| cached.slot != slot_a_name));
            assert!(state.pages.iter().any(|cached| cached.slot == slot_b_name));
            assert!(state.lanes.keys().all(|(slot, _, _)| slot != &slot_a_name));
            assert!(state.lanes.keys().any(|(slot, _, _)| slot == &slot_b_name));
            assert!(state.bots.keys().all(|(slot, _, _)| slot != &slot_a_name));
            assert!(state.bots.keys().any(|(slot, _, _)| slot == &slot_b_name));
        }
        assert_eq!(
            cache_page(
                &tg,
                &slot_a,
                INLINE_CACHE_EPOCH.load(Ordering::Acquire),
                page(&slot_a),
            )
            .unwrap_err()
            .code,
            "ACCOUNT_GONE"
        );
        assert_eq!(
            cache_bot(
                &tg,
                &slot_a,
                "gif",
                INLINE_CACHE_EPOCH.load(Ordering::Acquire),
                bot(),
            )
            .unwrap_err()
            .code,
            "ACCOUNT_GONE"
        );
        assert!(lane_token(&tg, &slot_a_name, slot_a.generation, "composer", 2).is_err());
        let state = state().lock().unwrap();
        assert!(state.pages.iter().all(|cached| cached.slot != slot_a_name));
        assert!(state.bots.keys().all(|(slot, _, _)| slot != &slot_a_name));
    }

    #[tokio::test]
    async fn inline_clear_cache_preserves_active_lanes_and_rejects_stale_writes() {
        let _guard = TEST_CACHE_LOCK.lock().await;
        let dir =
            std::env::temp_dir().join(format!("alpha-inline-clear-cache-{}", std::process::id()));
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let slot_id = i64::from(std::process::id()) * 1_000 + 301;
        let slot_name = slot_id.to_string();
        let handles = tg.test_seed_connected_slot(&slot_name, slot_id).await;
        let active_token = lane_token(&tg, &slot_name, handles.generation, "composer", 5).unwrap();
        let expired_token = Arc::new(CancelToken::new());
        {
            let mut state = state().lock().unwrap();
            state.lanes.insert(
                (slot_name.clone(), handles.generation, "expired".to_owned()),
                Lane {
                    sequence: 1,
                    token: expired_token.clone(),
                    touched: Instant::now() - RESULT_TTL - Duration::from_secs(1),
                },
            );
        }
        let make_page = || Page {
            slot: handles.slot.clone(),
            generation: handles.generation,
            peer_id: 7,
            username: "gif".into(),
            query: "dogs".into(),
            offset: "".into(),
            page: InlineBotPage {
                query_id: handles.slot.clone(),
                next_offset: None,
                gallery: false,
                switch_pm: None,
                switch_webview: None,
                results: Vec::new(),
            },
            raw: Vec::new(),
            expires: Instant::now() + Duration::from_secs(60),
            usable: Instant::now() + RESULT_TTL,
        };
        let make_bot = || Bot {
            input: tl::types::InputUser {
                user_id: 7,
                access_hash: 9,
            }
            .into(),
            id: 7,
            expires: Instant::now() + RESULT_TTL,
        };
        let pre_trim_epoch = INLINE_CACHE_EPOCH.load(Ordering::Acquire);
        cache_bot(&tg, &handles, "gif", pre_trim_epoch, make_bot()).unwrap();
        cache_page(&tg, &handles, pre_trim_epoch, make_page()).unwrap();

        clear_cache();

        assert_ne!(INLINE_CACHE_EPOCH.load(Ordering::Acquire), pre_trim_epoch);
        assert!(!active_token.is_cancelled());
        assert!(!expired_token.is_cancelled());
        {
            let state = state().lock().unwrap();
            assert!(state.bots.is_empty());
            assert!(state.pages.is_empty());
            assert!(state.lanes.contains_key(&(
                slot_name.clone(),
                handles.generation,
                "composer".to_owned(),
            )));
            assert!(!state.lanes.contains_key(&(
                slot_name.clone(),
                handles.generation,
                "expired".to_owned(),
            )));
        }
        // Sequence watermark survives clear_cache().
        assert!(lane_token(&tg, &slot_name, handles.generation, "composer", 4).is_err());
        assert!(lane_token(&tg, &slot_name, handles.generation, "composer", 5).is_err());
        // Pre-trim epoch writes return Ok(()) without repopulating caches.
        cache_bot(&tg, &handles, "gif", pre_trim_epoch, make_bot()).unwrap();
        cache_page(&tg, &handles, pre_trim_epoch, make_page()).unwrap();
        let state = state().lock().unwrap();
        assert!(state.bots.is_empty());
        assert!(state.pages.is_empty());
    }
    #[test]
    fn inline_query_id_remains_exact_json_string() {
        let page = InlineBotPage {
            query_id: i64::MAX.to_string(),
            next_offset: None,
            gallery: false,
            switch_pm: None,
            switch_webview: None,
            results: vec![],
        };
        assert_eq!(
            serde_json::to_value(page).unwrap()["queryId"],
            "9223372036854775807"
        );
    }
    #[test]
    fn inline_bot_general_topic_without_reply_is_not_message_one() {
        assert!(crate::forum::topic_reply_to(Some(crate::forum::GENERAL_TOPIC), None).is_none());
    }
    #[test]
    fn inline_bot_topic_reply_uses_thread_root_and_validates_peer() {
        let root = crate::forum::topic_reply_to(Some(42), None).unwrap();
        let tl::enums::InputReplyTo::Message(root) = root else {
            panic!("expected message reply")
        };
        assert_eq!(root.reply_to_msg_id, 42);
        assert_eq!(root.top_msg_id, None);

        let nested = crate::forum::topic_reply_to(Some(42), Some(57)).unwrap();
        let tl::enums::InputReplyTo::Message(nested) = nested else {
            panic!("expected message reply")
        };
        assert_eq!(nested.reply_to_msg_id, 57);
        assert_eq!(nested.top_msg_id, Some(42));
        assert_eq!(
            crate::forum::validate_optional_topic(123, Some(42))
                .unwrap_err()
                .code,
            "TOPIC_ID_INVALID"
        );
    }
}

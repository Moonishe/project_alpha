//! Telegram's account block list and the channel's current restrictions.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use grammers_client::{Client, tl};
use grammers_session::Session;
use grammers_session::types::{PeerId, PeerKind};
use serde::Serialize;
use tauri::State;

use crate::chats::{dialog_id, resolve_peer};
use crate::error::UiError;
use crate::store::chats::{self as cache, MessageRow};
use crate::tg::{Handles, Telegram};
use crate::updates::UiEvent;

const BLOCK_PAGE_SIZE: i32 = 100;
const RESTRICTION_PAGE_SIZE: i32 = 50;
static BLOCK_REVISION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedPeersSnapshot {
    pub peers: Vec<i64>,
    pub revision: u64,
    pub ready: bool,
}

#[derive(Default)]
struct BlockState {
    peers: HashSet<i64>,
    revision: u64,
    ready: bool,
    during_refresh: Option<HashMap<i64, bool>>,
}

impl BlockState {
    fn snapshot(&self) -> BlockedPeersSnapshot {
        let mut peers: Vec<_> = self.peers.iter().copied().collect();
        peers.sort_unstable();
        BlockedPeersSnapshot {
            peers,
            revision: self.revision,
            ready: self.ready,
        }
    }

    fn bump(&mut self) {
        self.revision = BLOCK_REVISION.fetch_add(1, Ordering::Relaxed) + 1;
    }

    fn set(&mut self, peer: i64, blocked: bool) -> bool {
        if let Some(pending) = self.during_refresh.as_mut() {
            pending.insert(peer, blocked);
        }
        let changed = if blocked {
            self.peers.insert(peer)
        } else {
            self.peers.remove(&peer)
        };
        if changed {
            self.bump();
        }
        changed
    }

    fn finish(&mut self, mut peers: HashSet<i64>) -> BlockedPeersSnapshot {
        for (peer, blocked) in self.during_refresh.take().into_iter().flatten() {
            if blocked {
                peers.insert(peer);
            } else {
                peers.remove(&peer);
            }
        }
        if !self.ready || self.peers != peers {
            self.peers = peers;
            self.ready = true;
            self.bump();
        }
        self.snapshot()
    }
}

#[derive(Default)]
pub(crate) struct BlockList {
    data: Mutex<BlockState>,
    refresh_lock: tokio::sync::Mutex<()>,
}

impl BlockList {
    fn state(&self) -> std::sync::MutexGuard<'_, BlockState> {
        self.data
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn snapshot(&self) -> BlockedPeersSnapshot {
        self.state().snapshot()
    }

    pub(crate) fn set(&self, peer: i64, blocked: bool) -> Option<BlockedPeersSnapshot> {
        let mut state = self.state();
        state.set(peer, blocked).then(|| state.snapshot())
    }

    pub(crate) async fn refresh(
        &self,
        client: &Client,
        force: bool,
    ) -> Result<BlockedPeersSnapshot, UiError> {
        let _guard = self.refresh_lock.lock().await;
        {
            let mut state = self.state();
            if state.ready && !force {
                return Ok(state.snapshot());
            }
            state.during_refresh = Some(HashMap::new());
        }
        match fetch_blocked(client).await {
            Ok(peers) => Ok(self.state().finish(peers)),
            Err(error) => {
                self.state().during_refresh = None;
                Err(error)
            }
        }
    }

    pub(crate) fn hides(
        &self,
        conn: &rusqlite::Connection,
        message: &MessageRow,
        hide_replies: bool,
    ) -> bool {
        if message.outgoing {
            return false;
        }
        let state = self.state();
        let sender = message
            .sender_id
            .or_else(|| (message.peer_id > 0).then_some(message.peer_id));
        if sender.is_some_and(|id| state.peers.contains(&id)) {
            return true;
        }
        hide_replies
            && !state.peers.is_empty()
            && message.reply_to_id.is_some_and(|id| {
                cache::get_message(conn, message.peer_id, id).is_some_and(|quote| {
                    !quote.outgoing
                        && quote
                            .sender_id
                            .is_some_and(|sender| state.peers.contains(&sender))
                })
            })
    }
}

impl From<BlockedPeersSnapshot> for UiEvent {
    fn from(snapshot: BlockedPeersSnapshot) -> Self {
        Self::BlockedPeers {
            peers: snapshot.peers,
            revision: snapshot.revision,
            ready: snapshot.ready,
        }
    }
}

async fn fetch_blocked(client: &Client) -> Result<HashSet<i64>, UiError> {
    use tl::enums::contacts::Blocked;
    let mut peers = HashSet::new();
    let mut offset = 0i32;
    loop {
        let page = client
            .invoke(&tl::functions::contacts::GetBlocked {
                my_stories_from: false,
                offset,
                limit: BLOCK_PAGE_SIZE,
            })
            .await?;
        let (rows, count) = match page {
            Blocked::Blocked(page) => (page.blocked, None),
            Blocked::Slice(page) => (page.blocked, Some(page.count)),
        };
        let len = rows.len() as i32;
        peers.extend(
            rows.into_iter()
                .map(|tl::enums::PeerBlocked::Blocked(row)| dialog_id(row.peer_id.into())),
        );
        offset = offset
            .checked_add(len)
            .ok_or_else(|| UiError::internal("invalid block-list page offset"))?;
        if count.is_none_or(|count| offset >= count) {
            return Ok(peers);
        }
        if len == 0 {
            return Err(UiError::internal("incomplete block-list page"));
        }
    }
}

pub(crate) fn main_block_delta(update: &tl::types::UpdatePeerBlocked) -> (i64, bool) {
    // The story-only flag is independent of membership in contacts.getBlocked.
    (dialog_id(update.peer_id.clone().into()), update.blocked)
}

fn check_window(window: &tauri::Window) -> Result<(), UiError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(UiError::new("FORBIDDEN", "main window required"))
    }
}

fn check_account(tg: &Telegram, handles: &Handles) -> Result<(), UiError> {
    if tg.slot_is_current(&handles.slot, handles.generation) {
        Ok(())
    } else {
        Err(UiError::new(
            "ACCOUNT_CHANGED",
            "account is no longer available",
        ))
    }
}

#[tauri::command]
pub async fn moderation_blocked_peers(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<BlockedPeersSnapshot, UiError> {
    check_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let result = handles
        .ui
        .block_list
        .refresh(&handles.client, false)
        .await?;
    check_account(&tg, &handles)?;
    Ok(result)
}

#[tauri::command]
pub async fn moderation_set_peer_blocked(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    blocked: bool,
) -> Result<BlockedPeersSnapshot, UiError> {
    check_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    if peer.id.kind() != PeerKind::User || peer_id == handles.self_id {
        return Err(UiError::new(
            "PEER_INVALID",
            "only another user's account can be blocked here",
        ));
    }
    check_account(&tg, &handles)?;
    let success = if blocked {
        handles
            .client
            .invoke(&tl::functions::contacts::Block {
                my_stories_from: false,
                id: (&peer).into(),
            })
            .await?
    } else {
        handles
            .client
            .invoke(&tl::functions::contacts::Unblock {
                my_stories_from: false,
                id: (&peer).into(),
            })
            .await?
    };
    check_account(&tg, &handles)?;
    if !success {
        return Err(UiError::new(
            "BLOCK_CHANGE_REJECTED",
            "Telegram did not confirm the change",
        ));
    }
    if let Some(snapshot) = handles.ui.block_list.set(peer_id, blocked) {
        handles.ui.send(vec![snapshot.into()]);
    }
    Ok(handles.ui.block_list.snapshot())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationIdentity {
    id: i64,
    name: Option<String>,
    username: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestrictionRow {
    target: ModerationIdentity,
    actor: Option<ModerationIdentity>,
    applied_at: i32,
    until_date: Option<i32>,
    removed: bool,
    rights: Vec<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestrictionsPage {
    permitted: bool,
    rows: Vec<RestrictionRow>,
    next_offset: Option<i32>,
}

fn identity_index(
    users: Vec<tl::enums::User>,
    chats: Vec<tl::enums::Chat>,
) -> HashMap<i64, ModerationIdentity> {
    let mut by_id = HashMap::with_capacity(users.len() + chats.len());
    for user in users {
        if let tl::enums::User::User(user) = user {
            let name = [user.first_name, user.last_name]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ");
            by_id.insert(
                user.id,
                ModerationIdentity {
                    id: user.id,
                    name: (!name.trim().is_empty()).then_some(name),
                    username: user.username,
                },
            );
        }
    }
    for chat in chats {
        let (id, name, username) = match chat {
            tl::enums::Chat::Channel(row) => (
                dialog_id(tl::types::PeerChannel { channel_id: row.id }.into()),
                row.title,
                row.username,
            ),
            tl::enums::Chat::Chat(row) => (-row.id, row.title, None),
            _ => continue,
        };
        by_id.insert(
            id,
            ModerationIdentity {
                id,
                name: Some(name),
                username,
            },
        );
    }
    by_id
}

fn identity(id: i64, known: &HashMap<i64, ModerationIdentity>) -> ModerationIdentity {
    known.get(&id).cloned().unwrap_or(ModerationIdentity {
        id,
        name: None,
        username: None,
    })
}

async fn load_known_actors(
    handles: &Handles,
    participants: &[tl::enums::ChannelParticipant],
    identities: &mut HashMap<i64, ModerationIdentity>,
) {
    let mut ids = HashSet::new();
    let mut input_users = Vec::new();
    for participant in participants {
        let tl::enums::ChannelParticipant::Banned(row) = participant else {
            continue;
        };
        if identities.contains_key(&row.kicked_by) || !ids.insert(row.kicked_by) {
            continue;
        }
        let Some(id) = PeerId::user(row.kicked_by) else {
            continue;
        };
        if let Ok(Some(peer)) = handles.session.peer_ref(id).await {
            if peer.auth.hash() != 0 {
                input_users.push((&peer).into());
            }
        }
    }
    if input_users.is_empty() {
        return;
    }
    let request = tl::functions::users::GetUsers { id: input_users };
    if let Ok(Ok(users)) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        handles.client.invoke(&request),
    )
    .await
    {
        identities.extend(identity_index(users, Vec::new()));
    }
}

fn restriction(
    participant: tl::enums::ChannelParticipant,
    known: &HashMap<i64, ModerationIdentity>,
) -> Option<RestrictionRow> {
    let tl::enums::ChannelParticipant::Banned(row) = participant else {
        return None;
    };
    let tl::enums::ChatBannedRights::Rights(rights) = row.banned_rights;
    let fields = [
        (rights.view_messages, "viewMessages"),
        (rights.send_messages, "sendMessages"),
        (rights.send_plain, "sendPlain"),
        (rights.send_media, "sendMedia"),
        (rights.send_photos, "sendPhotos"),
        (rights.send_videos, "sendVideos"),
        (rights.send_roundvideos, "sendRoundvideos"),
        (rights.send_audios, "sendAudios"),
        (rights.send_voices, "sendVoices"),
        (rights.send_docs, "sendDocs"),
        (rights.send_stickers, "sendStickers"),
        (rights.send_gifs, "sendGifs"),
        (rights.send_games, "sendGames"),
        (rights.send_inline, "sendInline"),
        (rights.embed_links, "embedLinks"),
        (rights.send_polls, "sendPolls"),
        (rights.send_reactions, "sendReactions"),
        (rights.change_info, "changeInfo"),
        (rights.invite_users, "inviteUsers"),
        (rights.pin_messages, "pinMessages"),
        (rights.manage_topics, "manageTopics"),
        (rights.edit_rank, "editRank"),
        (rights.manage_linked_peers, "manageLinkedPeers"),
    ];
    Some(RestrictionRow {
        target: identity(dialog_id(row.peer.into()), known),
        actor: (row.kicked_by > 0).then(|| identity(row.kicked_by, known)),
        applied_at: row.date,
        until_date: (rights.until_date > 0 && rights.until_date < i32::MAX)
            .then_some(rights.until_date),
        removed: rights.view_messages,
        rights: fields
            .into_iter()
            .filter_map(|(set, key)| set.then_some(key))
            .collect(),
    })
}

fn permission_denied(error: &grammers_client::InvocationError) -> bool {
    matches!(error, grammers_client::InvocationError::Rpc(rpc) if matches!(rpc.name.as_str(), "CHAT_ADMIN_REQUIRED" | "CHANNEL_PRIVATE" | "USER_NOT_PARTICIPANT"))
}

fn denied() -> RestrictionsPage {
    RestrictionsPage {
        permitted: false,
        rows: Vec::new(),
        next_offset: None,
    }
}

#[tauri::command]
pub async fn moderation_restrictions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    offset: i32,
) -> Result<RestrictionsPage, UiError> {
    check_window(&window)?;
    if offset < 0 {
        return Err(UiError::new(
            "OFFSET_INVALID",
            "negative participant offset",
        ));
    }
    let handles = tg.handles_for(&slot).await?;
    let peer = resolve_peer(&handles, peer_id).await?;
    if peer.id.kind() != PeerKind::Channel {
        return Ok(denied());
    }
    let own = handles
        .client
        .invoke(&tl::functions::channels::GetParticipant {
            channel: (&peer).into(),
            participant: tl::enums::InputPeer::PeerSelf,
        })
        .await;
    let tl::enums::channels::ChannelParticipant::Participant(own) = match own {
        Ok(result) => result,
        Err(error) if permission_denied(&error) => return Ok(denied()),
        Err(error) => return Err(error.into()),
    };
    let allowed = match own.participant {
        tl::enums::ChannelParticipant::Creator(_) => true,
        tl::enums::ChannelParticipant::Admin(admin) => {
            let tl::enums::ChatAdminRights::Rights(rights) = admin.admin_rights;
            rights.ban_users
        }
        _ => false,
    };
    if !allowed {
        return Ok(denied());
    }
    check_account(&tg, &handles)?;
    let page = handles
        .client
        .invoke(&tl::functions::channels::GetParticipants {
            channel: (&peer).into(),
            filter: tl::types::ChannelParticipantsBanned { q: String::new() }.into(),
            offset,
            limit: RESTRICTION_PAGE_SIZE,
            hash: 0,
        })
        .await;
    check_account(&tg, &handles)?;
    let page = match page {
        Ok(result) => result,
        Err(error) if permission_denied(&error) => return Ok(denied()),
        Err(error) => return Err(error.into()),
    };
    let tl::enums::channels::ChannelParticipants::Participants(page) = page else {
        return Ok(RestrictionsPage {
            permitted: true,
            rows: Vec::new(),
            next_offset: None,
        });
    };
    let count = page.participants.len() as i32;
    let next_offset = offset
        .checked_add(count)
        .filter(|next| count > 0 && *next < page.count);
    let mut known = identity_index(page.users, page.chats);
    load_known_actors(&handles, &page.participants, &mut known).await;
    check_account(&tg, &handles)?;
    let rows = page
        .participants
        .into_iter()
        .filter_map(|p| restriction(p, &known))
        .collect();
    Ok(RestrictionsPage {
        permitted: true,
        rows,
        next_offset,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_list_preserves_updates_that_arrive_while_collecting_pages() {
        let list = BlockList::default();
        list.state().during_refresh = Some(HashMap::new());
        list.set(10, false);
        list.set(11, true);
        let final_page = list.state().finish(HashSet::from([10, 12]));
        assert_eq!(final_page.peers, vec![11, 12]);
        assert!(final_page.ready);
    }

    #[test]
    fn a_story_only_update_does_not_put_the_peer_on_the_main_list() {
        let update = tl::types::UpdatePeerBlocked {
            blocked: false,
            blocked_my_stories_from: true,
            peer_id: tl::types::PeerUser { user_id: 123 }.into(),
        };
        assert_eq!(main_block_delta(&update), (123, false));
        assert_eq!(
            main_block_delta(&tl::types::UpdatePeerBlocked {
                blocked: true,
                ..update
            }),
            (123, true)
        );
    }
}

//! Guarded folder membership IPC and pure membership delta helpers.
//!
//! The caller supplies a fresh Telegram membership snapshot and the peer-ID
//! validator used by the application (for example,
//! `PeerId::from_bot_api_dialog_id(id).is_some()`). This module deliberately
//! does not duplicate Telegram's ID ranges or impose a selection limit.

use std::collections::HashSet;

/// Membership fields copied from the latest Telegram folder filter.
///
/// Other folder rules (title, kind flags, read/mute/archive filters, and so on)
/// are intentionally outside this snapshot so callers can leave them untouched
/// when they write the returned `include` list.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FolderMembershipSnapshot {
    pub include: Vec<i64>,
    pub pinned_peers: Vec<i64>,
    pub exclude: Vec<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum MembershipOperation {
    Add,
    Remove,
}

/// The exact positions occupied by one peer in the explicit include list.
///
/// Keeping positions on both sides lets undo restore this operation's own
/// change without taking a stale copy of unrelated folder membership.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IncludePositions {
    pub indices: Vec<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerMembershipDelta {
    pub peer_id: i64,
    pub before: IncludePositions,
    pub after: IncludePositions,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MembershipDeltaResult {
    pub snapshot: FolderMembershipSnapshot,
    /// Valid selected IDs whose explicit include membership changed.
    pub changed_ids: Vec<i64>,
    /// Valid selected IDs that were already in the requested state, or pinned.
    pub unchanged_ids: Vec<i64>,
    /// Valid selected IDs protected by the current exclusion rule.
    pub excluded_ids: Vec<i64>,
    /// Unique selected IDs rejected by the caller-provided validator.
    pub invalid_ids: Vec<i64>,
    /// Per-peer before/after include-list positions for this operation only.
    pub delta: Vec<PeerMembershipDelta>,
}

/// Applies an add/remove selection to a fresh membership snapshot.
///
/// Selection IDs are validated and deduplicated in input order. Exclusions
/// take precedence and are never changed. Pinned peers are left untouched, so
/// removing a pinned peer cannot silently unpin it. Existing include order is
/// preserved; additions are appended in selection order. The pinned and
/// exclusion lists are returned byte-for-byte as supplied.
pub fn apply_membership_delta<F>(
    snapshot: &FolderMembershipSnapshot,
    operation: MembershipOperation,
    selected_ids: &[i64],
    mut is_valid_peer_id: F,
) -> MembershipDeltaResult
where
    F: FnMut(i64) -> bool,
{
    let mut result = MembershipDeltaResult {
        snapshot: snapshot.clone(),
        ..MembershipDeltaResult::default()
    };

    let mut seen_valid = HashSet::new();
    let mut seen_invalid = HashSet::new();
    let seen_excluded: HashSet<i64> = snapshot.exclude.iter().copied().collect();
    let seen_pinned: HashSet<i64> = snapshot.pinned_peers.iter().copied().collect();
    let included: HashSet<i64> = snapshot.include.iter().copied().collect();
    let mut removed = HashSet::new();

    for &peer_id in selected_ids {
        if !is_valid_peer_id(peer_id) {
            if seen_invalid.insert(peer_id) {
                result.invalid_ids.push(peer_id);
            }
            continue;
        }
        if !seen_valid.insert(peer_id) {
            continue;
        }
        if seen_excluded.contains(&peer_id) {
            result.excluded_ids.push(peer_id);
            continue;
        }
        if seen_pinned.contains(&peer_id) {
            result.unchanged_ids.push(peer_id);
            continue;
        }

        let before = include_positions(&snapshot.include, peer_id);
        match operation {
            MembershipOperation::Add if before.indices.is_empty() => {
                let index = result.snapshot.include.len();
                result.snapshot.include.push(peer_id);
                result.changed_ids.push(peer_id);
                result.delta.push(PeerMembershipDelta {
                    peer_id,
                    before,
                    after: IncludePositions {
                        indices: vec![index],
                    },
                });
            }
            MembershipOperation::Add => result.unchanged_ids.push(peer_id),
            MembershipOperation::Remove if included.contains(&peer_id) => {
                removed.insert(peer_id);
                result.changed_ids.push(peer_id);
                result.delta.push(PeerMembershipDelta {
                    peer_id,
                    before,
                    after: IncludePositions::default(),
                });
            }
            MembershipOperation::Remove => result.unchanged_ids.push(peer_id),
        }
    }

    if !removed.is_empty() {
        result
            .snapshot
            .include
            .retain(|peer_id| !removed.contains(peer_id));
    }

    // Exclusions and pins are intentionally not canonicalized or rewritten;
    // only selected IDs are normalized, so unrelated snapshot data is exact.
    result
}

fn include_positions(include: &[i64], peer_id: i64) -> IncludePositions {
    IncludePositions {
        indices: include
            .iter()
            .enumerate()
            .filter_map(|(index, id)| (*id == peer_id).then_some(index))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        apply_membership_delta, FolderMembershipSnapshot, IncludePositions, MembershipOperation,
        PeerMembershipDelta,
    };

    fn valid_dialog_id(id: i64) -> bool {
        // The production caller supplies grammers' canonical peer-ID parser.
        // These focused tests only need to distinguish the zero sentinel.
        id != 0
    }

    #[test]
    fn add_dedupes_selection_and_preserves_excluded_pinned_and_other_members() {
        let snapshot = FolderMembershipSnapshot {
            include: vec![10, 20],
            pinned_peers: vec![20],
            exclude: vec![-30],
        };

        let result = apply_membership_delta(
            &snapshot,
            MembershipOperation::Add,
            &[40, 40, 20, -30, 50],
            valid_dialog_id,
        );

        assert_eq!(result.snapshot.include, vec![10, 20, 40, 50]);
        assert_eq!(result.snapshot.pinned_peers, vec![20]);
        assert_eq!(result.snapshot.exclude, vec![-30]);
        assert_eq!(result.changed_ids, vec![40, 50]);
        assert_eq!(result.unchanged_ids, vec![20]);
        assert_eq!(result.excluded_ids, vec![-30]);
        assert!(result.invalid_ids.is_empty());
        assert_eq!(
            result.delta,
            vec![
                PeerMembershipDelta {
                    peer_id: 40,
                    before: IncludePositions::default(),
                    after: IncludePositions { indices: vec![2] },
                },
                PeerMembershipDelta {
                    peer_id: 50,
                    before: IncludePositions::default(),
                    after: IncludePositions { indices: vec![3] },
                },
            ]
        );
        assert_eq!(snapshot.include, vec![10, 20]);
    }

    #[test]
    fn remove_captures_original_positions_and_keeps_pins_and_exclusions() {
        let snapshot = FolderMembershipSnapshot {
            include: vec![11, 22, 33, 44, 22],
            pinned_peers: vec![33],
            exclude: vec![-55],
        };

        let result = apply_membership_delta(
            &snapshot,
            MembershipOperation::Remove,
            &[22, 33, -55, 66, 22],
            valid_dialog_id,
        );

        assert_eq!(result.snapshot.include, vec![11, 33, 44]);
        assert_eq!(result.snapshot.pinned_peers, vec![33]);
        assert_eq!(result.snapshot.exclude, vec![-55]);
        assert_eq!(result.changed_ids, vec![22]);
        assert_eq!(result.unchanged_ids, vec![33, 66]);
        assert_eq!(result.excluded_ids, vec![-55]);
        assert_eq!(
            result.delta,
            vec![PeerMembershipDelta {
                peer_id: 22,
                before: IncludePositions {
                    indices: vec![1, 4],
                },
                after: IncludePositions::default(),
            }]
        );
    }

    #[test]
    fn invalid_ids_are_reported_once_and_do_not_change_membership() {
        let snapshot = FolderMembershipSnapshot {
            include: vec![1],
            pinned_peers: vec![],
            exclude: vec![],
        };

        let result = apply_membership_delta(
            &snapshot,
            MembershipOperation::Add,
            &[0, 0, 1, 2],
            valid_dialog_id,
        );

        assert_eq!(result.snapshot.include, vec![1, 2]);
        assert_eq!(result.changed_ids, vec![2]);
        assert_eq!(result.unchanged_ids, vec![1]);
        assert_eq!(result.invalid_ids, vec![0]);
        assert!(result.excluded_ids.is_empty());
        assert_eq!(result.delta.len(), 1);
        assert_eq!(result.delta[0].peer_id, 2);
    }
}

// The IPC protocol is prepare -> apply, with server-owned intent and undo receipts.
// Tokens are scoped to the exact slot lifecycle and expire; they are not authority
// to alter a different account. Telegram has no compare-and-swap for filters.
use crate::{
    actions, chats,
    error::UiError,
    tg::{Handles, Telegram},
};
use grammers_client::tl;
use grammers_session::types::PeerId;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

/// Per-slot async write lock registry with automatic dead-entry pruning.
/// Shared with save/pin/delete/order in `actions.rs` so slow network operations
/// in slot A never block slot B while preserving per-slot consistency.
static SLOT_FOLDER_WRITES: LazyLock<
    std::sync::Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
> = LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

pub(crate) async fn lock_slot_write(slot: &str) -> Result<tokio::sync::OwnedMutexGuard<()>, UiError> {
    let lock = {
        let mut map = SLOT_FOLDER_WRITES.lock().map_err(UiError::internal)?;
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(slot).and_then(std::sync::Weak::upgrade) {
            existing
        } else {
            let fresh = std::sync::Arc::new(tokio::sync::Mutex::new(()));
            map.insert(slot.to_owned(), std::sync::Arc::downgrade(&fresh));
            fresh
        }
    };
    Ok(lock.lock_owned().await)
}

#[derive(serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct FolderMembershipInput {
    pub folder_id: i32,
    pub peer_ids: Vec<i64>,
    pub operation: MembershipOperation,
}

#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FolderMembershipPreview {
    pub token: String,
    pub slot: String,
    pub generation: u64,
    pub self_id: i64,
    pub folder_id: i32,
    pub peer_ids: Vec<i64>,
    pub excluded_ids: Vec<i64>,
}

#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FolderMembershipChange {
    pub peer_id: i64,
    pub before_include: Vec<usize>,
    pub after_include: Vec<usize>,
    pub before_exclude: Vec<usize>,
    pub after_exclude: Vec<usize>,
}

#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FolderMembershipResult {
    pub slot: String,
    pub generation: u64,
    pub folder_id: i32,
    /// Only IDs verified in the readback, never the requested count.
    pub confirmed_ids: Vec<i64>,
    pub unchanged_ids: Vec<i64>,
    pub delta: Vec<FolderMembershipChange>,
    pub undo_token: Option<String>,
    /// A transport/readback failure must not be retried blindly.
    pub uncertain: bool,
}

#[derive(Clone)]
struct Intent {
    slot: String,
    generation: u64,
    self_id: i64,
    folder_id: i32,
    revision: u64,
    peer_ids: Vec<i64>,
    operation: MembershipOperation,
    excluded_ids: Vec<i64>,
    created: Instant,
}
#[derive(Clone)]
struct Undo {
    intent: Intent,
    revision: u64,
    before: tl::types::DialogFilter,
    after: tl::types::DialogFilter,
    delta: Vec<FolderMembershipChange>,
}
#[derive(Clone, Copy)]
struct Revision {
    value: u64,
    updated: Instant,
}
#[derive(Default)]
struct Receipts {
    next: u64,
    intents: HashMap<String, Intent>,
    undo: HashMap<String, Undo>,
    revisions: HashMap<(String, u64, i32), Revision>,
}
static RECEIPTS: LazyLock<Mutex<Receipts>> = LazyLock::new(|| Mutex::new(Receipts::default()));
fn prune_expired(r: &mut Receipts, max_age: Duration) {
    r.intents.retain(|_, x| x.created.elapsed() < max_age);
    r.undo.retain(|_, x| x.intent.created.elapsed() < max_age);
    // Keep epochs referenced by live receipts. A consumed intent can still be
    // in its asynchronous write/readback phase, so also retain recently
    // updated orphaned epochs for one receipt lifetime before pruning them.
    let active_revisions: HashSet<_> = r
        .intents
        .values()
        .map(|intent| (intent.slot.clone(), intent.generation, intent.folder_id))
        .chain(r.undo.values().map(|receipt| {
            (
                receipt.intent.slot.clone(),
                receipt.intent.generation,
                receipt.intent.folder_id,
            )
        }))
        .collect();
    r.revisions.retain(|key, revision| {
        active_revisions.contains(key) || revision.updated.elapsed() < max_age
    });
}
fn receipts() -> Result<std::sync::MutexGuard<'static, Receipts>, UiError> {
    let mut r = RECEIPTS.lock().map_err(UiError::internal)?;
    prune_expired(&mut r, Duration::from_secs(600));
    Ok(r)
}
fn token(r: &mut Receipts) -> String {
    r.next += 1;
    format!("folder-{}", r.next)
}
fn revision(r: &Receipts, slot: &str, generation: u64, folder_id: i32) -> u64 {
    r.revisions
        .get(&(slot.to_owned(), generation, folder_id))
        .map(|revision| revision.value)
        .unwrap_or_default()
}
fn bump_revision(r: &mut Receipts, slot: &str, generation: u64, folder_id: i32) -> u64 {
    let value = r
        .revisions
        .entry((slot.to_owned(), generation, folder_id))
        .or_insert(Revision {
            value: 0,
            updated: Instant::now(),
        });
    value.value = value.value.saturating_add(1);
    value.updated = Instant::now();
    value.value
}

/// Mark a local folder write performed by the general folder editor or pin
/// path. Call while holding `lock_slot_write(&slot)`, after Telegram accepts the write.
pub(crate) fn note_folder_write(slot: &str, generation: u64, folder_id: i32) {
    match receipts() {
        Ok(mut r) => {
            bump_revision(&mut r, slot, generation, folder_id);
        }
        Err(error) => tracing::error!(
            "could not advance folder membership revision: {}",
            error.message
        ),
    }
}
pub(crate) fn note_folder_order_write(slot: &str, generation: u64, folder_ids: &[i32]) {
    match receipts() {
        Ok(mut r) => {
            for &folder_id in folder_ids {
                bump_revision(&mut r, slot, generation, folder_id);
            }
        }
        Err(error) => tracing::error!(
            "could not advance folder order revisions: {}",
            error.message
        ),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UndoAttempt {
    Failed,
    Uncertain(u64),
    Confirmed,
}

fn finish_undo_attempt(r: &mut Receipts, token: &str, outcome: UndoAttempt) {
    match outcome {
        UndoAttempt::Failed => {}
        UndoAttempt::Uncertain(revision) => {
            if let Some(receipt) = r.undo.get_mut(token) {
                receipt.revision = revision;
            }
        }
        UndoAttempt::Confirmed => {
            r.undo.remove(token);
        }
    }
}

fn undo_snapshot_matches(receipt: &Undo, fresh: &tl::types::DialogFilter, revision: u64) -> bool {
    receipt.revision == revision && fresh == &receipt.after
}
fn conflict() -> UiError {
    UiError::new(
        "FOLDER_CONFLICT",
        "Папка изменилась. Перечитайте её и повторите подтверждение",
    )
}
fn ambiguous_error(e: &UiError) -> bool {
    matches!(e.code.as_str(), "NETWORK" | "INTERNAL")
}
fn same_identity(slot: &str, generation: u64, self_id: i64, intent: &Intent) -> bool {
    intent.slot == slot && intent.generation == generation && intent.self_id == self_id
}
pub(crate) fn editable_filter(
    filters: Vec<tl::enums::DialogFilter>,
    id: i32,
) -> Result<tl::types::DialogFilter, UiError> {
    if id < 2 {
        return Err(UiError::new(
            "INVALID_FOLDER",
            "Системную папку нельзя изменить",
        ));
    }
    filters
        .into_iter()
        .find_map(|f| match f {
            tl::enums::DialogFilter::Filter(f) if f.id == id => Some(f),
            _ => None,
        })
        .ok_or_else(|| {
            UiError::new(
                "INVALID_FOLDER",
                "Папка не найдена или недоступна для изменения",
            )
        })
}
fn current(tg: &Telegram, h: &Handles, intent: Option<&Intent>) -> Result<(), UiError> {
    if !tg.slot_is_current(&h.slot, h.generation)
        || intent.is_some_and(|i| !same_identity(&h.slot, h.generation, h.self_id, i))
    {
        return Err(UiError::new(
            "ACCOUNT_GONE",
            "Аккаунт изменился; действие отменено",
        ));
    }
    Ok(())
}
fn positions(peers: &[tl::enums::InputPeer], id: i64, me: i64) -> Vec<usize> {
    peers
        .iter()
        .enumerate()
        .filter_map(|(n, p)| (chats::input_peer_id(p, me) == Some(id)).then_some(n))
        .collect()
}
fn exclusions(f: &tl::types::DialogFilter, ids: &[i64], me: i64) -> Vec<i64> {
    ids.iter()
        .copied()
        .filter(|id| !positions(&f.exclude_peers, *id, me).is_empty())
        .collect()
}
fn changes(
    before: &tl::types::DialogFilter,
    after: &tl::types::DialogFilter,
    ids: &[i64],
    me: i64,
) -> Vec<FolderMembershipChange> {
    ids.iter()
        .filter_map(|&id| {
            let x = FolderMembershipChange {
                peer_id: id,
                before_include: positions(&before.include_peers, id, me),
                after_include: positions(&after.include_peers, id, me),
                before_exclude: positions(&before.exclude_peers, id, me),
                after_exclude: positions(&after.exclude_peers, id, me),
            };
            (x.before_include.len() != x.after_include.len()
                || x.before_exclude.len() != x.after_exclude.len())
            .then_some(x)
        })
        .collect()
}

pub async fn prepare(
    tg: &Telegram,
    slot: &str,
    self_id: i64,
    input: FolderMembershipInput,
) -> Result<FolderMembershipPreview, UiError> {
    let h = actions::handles_for_action(tg, Some(slot)).await?;
    current(tg, &h, None)?;
    if self_id != h.self_id {
        return Err(UiError::new("ACCOUNT_GONE", "Владелец аккаунта изменился"));
    }
    if input.folder_id < 2 || input.peer_ids.is_empty() {
        return Err(UiError::new("INVALID_FOLDER", "Выберите папку и чаты"));
    }
    let mut seen = HashSet::new();
    let ids: Vec<_> = input
        .peer_ids
        .into_iter()
        .filter(|id| seen.insert(*id))
        .collect();
    resolve(&h, &ids).await?;
    let _guard = lock_slot_write(&h.slot).await?;
    let f = actions::editable_folder(&h, input.folder_id).await?;
    current(tg, &h, None)?;
    let excluded_ids = exclusions(&f, &ids, h.self_id);
    let mut r = receipts()?;
    let folder_revision = revision(&r, &h.slot, h.generation, input.folder_id);
    let intent = Intent {
        slot: h.slot.clone(),
        generation: h.generation,
        self_id: h.self_id,
        folder_id: input.folder_id,
        revision: folder_revision,
        peer_ids: ids.clone(),
        operation: input.operation,
        excluded_ids: excluded_ids.clone(),
        created: Instant::now(),
    };
    let token = token(&mut r);
    r.intents.insert(token.clone(), intent);
    Ok(FolderMembershipPreview {
        token,
        slot: h.slot,
        generation: h.generation,
        self_id: h.self_id,
        folder_id: input.folder_id,
        peer_ids: ids,
        excluded_ids,
    })
}
async fn resolve(h: &Handles, ids: &[i64]) -> Result<Vec<tl::enums::InputPeer>, UiError> {
    let mut peers = Vec::with_capacity(ids.len());
    for &id in ids {
        if PeerId::from_bot_api_dialog_id(id).is_none() {
            return Err(UiError::new("PEER_UNKNOWN", "Некорректный ID чата"));
        }
        peers.push(if id == h.self_id {
            tl::enums::InputPeer::PeerSelf
        } else {
            (&chats::resolve_peer(h, id).await?).into()
        });
    }
    Ok(peers)
}

#[derive(Clone, Default)]
struct Facts {
    kind: &'static str,
    bot: bool,
    contact: bool,
    archived: bool,
    muted: bool,
    unread: bool,
}
fn rule_matches(f: &tl::types::DialogFilter, d: &Facts) -> bool {
    if (f.exclude_archived && d.archived)
        || (f.exclude_muted && d.muted)
        || (f.exclude_read && !d.unread)
    {
        return false;
    }
    match d.kind {
        "user" => {
            if d.bot {
                f.bots
            } else if d.contact {
                f.contacts
            } else {
                f.non_contacts
            }
        }
        "group" => f.groups,
        "channel" => f.broadcasts,
        _ => false,
    }
}
async fn facts(
    h: &Handles,
    peers: &[tl::enums::InputPeer],
) -> Result<HashMap<i64, Facts>, UiError> {
    let mut result = HashMap::new();
    // Batching is a transport detail, never a selection limit.
    for chunk in peers.chunks(100) {
        let tl::enums::messages::PeerDialogs::Dialogs(response) = h
            .client
            .invoke(&tl::functions::messages::GetPeerDialogs {
                peers: chunk
                    .iter()
                    .cloned()
                    .map(|peer| tl::types::InputDialogPeer { peer }.into())
                    .collect(),
            })
            .await?;
        for dialog in response.dialogs {
            let tl::enums::Dialog::Dialog(d) = dialog else {
                continue;
            };
            let id = chats::dialog_id(PeerId::from(d.peer.clone()));
            let mut item = Facts {
                archived: d.folder_id == Some(1),
                unread: d.unread_count > 0 || d.unread_mark,
                ..Facts::default()
            };
            let tl::enums::PeerNotifySettings::Settings(notify) = d.notify_settings;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs() as i64;
            item.muted = notify
                .mute_until
                .is_some_and(|until| i64::from(until) > now);
            match d.peer {
                tl::enums::Peer::User(u) => {
                    if let Some(user) = response.users.iter().find_map(|x| match x {
                        tl::enums::User::User(v) if v.id == u.user_id => Some(v),
                        _ => None,
                    }) {
                        item.kind = if user.is_self { "saved" } else { "user" };
                        item.bot = user.bot;
                        item.contact = user.contact;
                    }
                }
                tl::enums::Peer::Chat(_) => item.kind = "group",
                tl::enums::Peer::Channel(c) => {
                    if let Some(channel) = response.chats.iter().find_map(|x| match x {
                        tl::enums::Chat::Channel(v) if v.id == c.channel_id => Some(v),
                        _ => None,
                    }) {
                        item.kind = if channel.broadcast {
                            "channel"
                        } else {
                            "group"
                        };
                    }
                }
            }
            result.insert(id, item);
        }
    }
    Ok(result)
}

fn apply(
    f: &mut tl::types::DialogFilter,
    intent: &Intent,
    peers: &[tl::enums::InputPeer],
    facts: &HashMap<i64, Facts>,
    confirm: bool,
) -> Result<Vec<i64>, UiError> {
    if exclusions(f, &intent.peer_ids, intent.self_id) != intent.excluded_ids {
        return Err(conflict());
    }
    if intent.operation == MembershipOperation::Add && !intent.excluded_ids.is_empty() && !confirm {
        return Err(UiError::new(
            "FOLDER_CONFIRM_EXCLUSIONS",
            "Подтвердите снятие исключений",
        ));
    }
    let mut unchanged = Vec::new();
    let mut selected = Vec::new();
    // Validate the entire group before mutating even this temporary snapshot.
    for &id in &intent.peer_ids {
        let included = !positions(&f.include_peers, id, intent.self_id).is_empty();
        let pinned = !positions(&f.pinned_peers, id, intent.self_id).is_empty();
        let excluded = !positions(&f.exclude_peers, id, intent.self_id).is_empty();
        let fact = facts
            .get(&id)
            .filter(|x| !x.kind.is_empty())
            .ok_or_else(|| {
                UiError::new(
                    "PEER_UNKNOWN",
                    "Не удалось проверить актуальное состояние чата",
                )
            })?;
        let by_rule = rule_matches(f, fact);
        match intent.operation {
            MembershipOperation::Add => {
                if !excluded && (included || pinned || by_rule) {
                    unchanged.push(id);
                    continue;
                }
                if !included && !pinned && !by_rule {
                    selected.push(id);
                }
            }
            MembershipOperation::Remove => {
                if excluded {
                    unchanged.push(id);
                    continue;
                }
                if pinned {
                    return Err(UiError::new(
                        "FOLDER_PINNED",
                        "Сначала подтвердите снятие закрепления",
                    ));
                }
                if by_rule {
                    return Err(UiError::new(
                        "FOLDER_RULE_MATCH",
                        "Правила папки возвращают этот чат; требуется отдельное исключение",
                    ));
                }
                if !included {
                    unchanged.push(id);
                    continue;
                }
                selected.push(id);
            }
        }
    }
    if intent.operation == MembershipOperation::Add {
        f.exclude_peers.retain(|p| {
            !chats::input_peer_id(p, intent.self_id).is_some_and(|id| intent.peer_ids.contains(&id))
        });
    }
    let ids = |peers: &[tl::enums::InputPeer]| {
        peers
            .iter()
            .filter_map(|p| chats::input_peer_id(p, intent.self_id))
            .collect()
    };
    let snapshot = FolderMembershipSnapshot {
        include: ids(&f.include_peers),
        pinned_peers: ids(&f.pinned_peers),
        exclude: ids(&f.exclude_peers),
    };
    let delta = apply_membership_delta(&snapshot, intent.operation, &selected, |id| {
        PeerId::from_bot_api_dialog_id(id).is_some()
    });
    match intent.operation {
        MembershipOperation::Remove => f.include_peers.retain(|p| {
            !chats::input_peer_id(p, intent.self_id)
                .is_some_and(|id| delta.changed_ids.contains(&id))
        }),
        MembershipOperation::Add => {
            for (&id, peer) in intent.peer_ids.iter().zip(peers) {
                if delta.changed_ids.contains(&id) {
                    f.include_peers.push(peer.clone());
                }
            }
        }
    }
    Ok(unchanged)
}

pub async fn execute(
    tg: &Telegram,
    slot: &str,
    token: &str,
    confirm_exclusions: bool,
) -> Result<FolderMembershipResult, UiError> {
    let intent = receipts()?
        .intents
        .get(token)
        .cloned()
        .ok_or_else(conflict)?;
    let h = actions::handles_for_action(tg, Some(slot)).await?;
    current(tg, &h, Some(&intent))?;
    let peers = resolve(&h, &intent.peer_ids).await?;
    let _guard = lock_slot_write(&h.slot).await?;
    // Recheck token after waiting: concurrent submissions must write at most once.
    let intent_is_current = {
        let r = receipts()?;
        r.intents.contains_key(token)
            && revision(&r, &h.slot, h.generation, intent.folder_id) == intent.revision
    };
    if !intent_is_current {
        return Err(conflict());
    }
    let peer_facts = facts(&h, &peers).await?;
    let before = actions::editable_folder(&h, intent.folder_id).await?;
    let mut after = before.clone();
    let unchanged = apply(&mut after, &intent, &peers, &peer_facts, confirm_exclusions)?;
    current(tg, &h, Some(&intent))?;
    let delta = changes(&before, &after, &intent.peer_ids, h.self_id);
    receipts()?.intents.remove(token);
    if delta.is_empty() {
        let observed = actions::editable_folder(&h, intent.folder_id).await?;
        current(tg, &h, Some(&intent))?;
        if observed != after {
            return Err(conflict());
        }
        // A no-op can depend on mutable read/mute/archive facts just like a
        // write readback. Refresh them after the latest folder read before
        // confirming any selected ID, including a mixed or bulk selection.
        let rule_peers: Vec<_> = intent
            .peer_ids
            .iter()
            .zip(&peers)
            .filter_map(|(&id, peer)| {
                membership_matches(&observed, id, h.self_id, &HashMap::new())
                    .is_none()
                    .then(|| peer.clone())
            })
            .collect();
        let fresh_facts = facts(&h, &rule_peers).await?;
        current(tg, &h, Some(&intent))?;
        if !noop_membership_matches(&observed, &intent, &fresh_facts) {
            return Err(conflict());
        }
        return Ok(FolderMembershipResult {
            slot: h.slot,
            generation: h.generation,
            folder_id: intent.folder_id,
            confirmed_ids: intent.peer_ids,
            unchanged_ids: unchanged,
            delta,
            undo_token: None,
            uncertain: false,
        });
    }
    write_and_read(tg, &h, intent, before, after, delta, unchanged, true, None).await
}

fn membership_matches(
    f: &tl::types::DialogFilter,
    id: i64,
    me: i64,
    facts: &HashMap<i64, Facts>,
) -> Option<bool> {
    if !positions(&f.exclude_peers, id, me).is_empty() {
        return Some(false);
    }
    if !positions(&f.include_peers, id, me).is_empty()
        || !positions(&f.pinned_peers, id, me).is_empty()
    {
        return Some(true);
    }
    facts
        .get(&id)
        .filter(|x| !x.kind.is_empty())
        .map(|x| rule_matches(f, x))
}

fn noop_membership_matches(
    observed: &tl::types::DialogFilter,
    intent: &Intent,
    fresh_facts: &HashMap<i64, Facts>,
) -> bool {
    intent.peer_ids.iter().all(|&id| {
        membership_matches(observed, id, intent.self_id, fresh_facts)
            == Some(intent.operation == MembershipOperation::Add)
    })
}

async fn write_and_read(
    tg: &Telegram,
    h: &Handles,
    intent: Intent,
    before: tl::types::DialogFilter,
    after: tl::types::DialogFilter,
    delta: Vec<FolderMembershipChange>,
    unchanged: Vec<i64>,
    allow_undo: bool,
    existing_undo_token: Option<&str>,
) -> Result<FolderMembershipResult, UiError> {
    current(tg, h, Some(&intent))?;
    let write = h
        .client
        .invoke(&tl::functions::messages::UpdateDialogFilter {
            id: intent.folder_id,
            filter: Some(tl::enums::DialogFilter::Filter(after.clone())),
        })
        .await
        .map_err(UiError::from);
    current(tg, h, Some(&intent))?;
    if let Err(e) = &write {
        // Definite Telegram errors include its actual membership limits.
        if !ambiguous_error(e) {
            return Err(e.clone());
        }
    }
    let write_may_have_applied =
        matches!(write.as_ref(), Ok(true)) || write.as_ref().is_err_and(ambiguous_error);
    let write_revision = {
        let mut r = receipts()?;
        if write_may_have_applied {
            let revision = bump_revision(&mut r, &h.slot, h.generation, intent.folder_id);
            if let Some(token) = existing_undo_token {
                finish_undo_attempt(&mut r, token, UndoAttempt::Uncertain(revision));
            }
            revision
        } else {
            if let Some(token) = existing_undo_token {
                finish_undo_attempt(&mut r, token, UndoAttempt::Failed);
            }
            revision(&r, &h.slot, h.generation, intent.folder_id)
        }
    };
    h.ui.send(vec![crate::updates::UiEvent::FoldersChanged]);
    // Refresh rule-dependent facts after the write; an unread/mute/archive
    // update can change automatic membership without changing the filter.
    let rule_ids: Vec<_> = if allow_undo {
        intent
            .peer_ids
            .iter()
            .copied()
            .filter(|&id| membership_matches(&after, id, h.self_id, &HashMap::new()).is_none())
            .collect()
    } else {
        Vec::new()
    };
    let fresh_facts = if rule_ids.is_empty() {
        HashMap::new()
    } else {
        match resolve(h, &rule_ids).await {
            Ok(peers) => facts(h, &peers).await.unwrap_or_default(),
            Err(_) => HashMap::new(),
        }
    };
    let readback = actions::editable_folder(h, intent.folder_id).await;
    current(tg, h, Some(&intent))?;
    let mut result = FolderMembershipResult {
        slot: h.slot.clone(),
        generation: h.generation,
        folder_id: intent.folder_id,
        confirmed_ids: Vec::new(),
        unchanged_ids: unchanged,
        delta: Vec::new(),
        undo_token: None,
        uncertain: true,
    };
    let Ok(observed) = readback else {
        return Ok(result);
    };
    // The full filter readback must match before claiming our delta.
    if observed != after {
        return Ok(result);
    }
    result.confirmed_ids = if allow_undo {
        intent
            .peer_ids
            .iter()
            .copied()
            .filter(|&id| {
                membership_matches(&observed, id, h.self_id, &fresh_facts)
                    == Some(intent.operation == MembershipOperation::Add)
            })
            .collect()
    } else {
        intent.peer_ids.clone()
    }; // Undo confirms restored delta, not original intent.
    if result.confirmed_ids.len() != intent.peer_ids.len() || !matches!(write, Ok(true)) {
        return Ok(result);
    } // Could be another device's change.
    result.uncertain = false;
    result.delta = delta.clone();
    if let Some(token) = existing_undo_token {
        let mut r = receipts()?;
        finish_undo_attempt(&mut r, token, UndoAttempt::Confirmed);
    }
    if allow_undo {
        let mut r = receipts()?;
        let token = token(&mut r);
        r.undo.insert(
            token.clone(),
            Undo {
                intent,
                revision: write_revision,
                before,
                after,
                delta,
            },
        );
        result.undo_token = Some(token);
    }
    Ok(result)
}

pub async fn undo(
    tg: &Telegram,
    slot: &str,
    token: &str,
) -> Result<FolderMembershipResult, UiError> {
    let receipt = receipts()?.undo.get(token).cloned().ok_or_else(conflict)?;
    let h = actions::handles_for_action(tg, Some(slot)).await?;
    current(tg, &h, Some(&receipt.intent))?;
    let _guard = lock_slot_write(&h.slot).await?;
    if !receipts()?.undo.contains_key(token) {
        return Err(conflict());
    }
    let fresh = actions::editable_folder(&h, receipt.intent.folder_id).await?;
    current(tg, &h, Some(&receipt.intent))?;
    let current_revision = {
        let r = receipts()?;
        revision(&r, &h.slot, h.generation, receipt.intent.folder_id)
    };
    if receipt.revision != current_revision {
        return Err(conflict());
    }
    // A previous undo request may have reached Telegram while its readback
    // timed out. Confirm that exact before snapshot and consume the token
    // without writing a second time.
    if fresh == receipt.before {
        let ids = receipt.delta.iter().map(|change| change.peer_id).collect();
        let mut r = receipts()?;
        finish_undo_attempt(&mut r, token, UndoAttempt::Confirmed);
        return Ok(FolderMembershipResult {
            slot: h.slot,
            generation: h.generation,
            folder_id: receipt.intent.folder_id,
            confirmed_ids: ids,
            unchanged_ids: Vec::new(),
            delta: Vec::new(),
            undo_token: None,
            uncertain: false,
        });
    }
    // Preserve the current folder fields and restore only this receipt's
    // include/exclude positions. A changed snapshot is never overwritten.
    if !undo_snapshot_matches(&receipt, &fresh, current_revision) {
        return Err(conflict());
    }
    let mut restored = fresh.clone();
    let changed: HashSet<_> = receipt.delta.iter().map(|x| x.peer_id).collect();
    restore_selected(
        &mut restored.include_peers,
        &receipt.before.include_peers,
        &changed,
        h.self_id,
    );
    restore_selected(
        &mut restored.exclude_peers,
        &receipt.before.exclude_peers,
        &changed,
        h.self_id,
    );
    let ids: Vec<_> = receipt.delta.iter().map(|x| x.peer_id).collect();
    let delta = changes(&fresh, &restored, &ids, h.self_id);
    let mut intent = receipt.intent.clone();
    intent.peer_ids = ids;
    write_and_read(
        tg,
        &h,
        intent,
        fresh,
        restored,
        delta,
        Vec::new(),
        false,
        Some(token),
    )
    .await
}
fn restore_selected(
    target: &mut Vec<tl::enums::InputPeer>,
    before: &[tl::enums::InputPeer],
    ids: &HashSet<i64>,
    me: i64,
) {
    target.retain(|p| !chats::input_peer_id(p, me).is_some_and(|id| ids.contains(&id)));
    for (index, peer) in before.iter().enumerate() {
        if chats::input_peer_id(peer, me).is_some_and(|id| ids.contains(&id)) {
            target.insert(index.min(target.len()), peer.clone());
        }
    }
}

#[cfg(test)]
mod transaction_tests {
    use super::*;
    fn user(id: i64) -> tl::enums::InputPeer {
        tl::types::InputPeerUser {
            user_id: id,
            access_hash: 42,
        }
        .into()
    }
    fn filter() -> tl::types::DialogFilter {
        tl::types::DialogFilter {
            contacts: false,
            non_contacts: false,
            groups: false,
            broadcasts: false,
            bots: false,
            exclude_muted: false,
            exclude_read: false,
            exclude_archived: false,
            title_noanimate: true,
            id: 8,
            title: tl::types::TextWithEntities {
                text: "Latest title".into(),
                entities: vec![],
            }
            .into(),
            emoticon: Some("X".into()),
            color: Some(5),
            pinned_peers: vec![user(7)],
            include_peers: vec![user(10), user(20)],
            exclude_peers: vec![user(30)],
        }
    }
    fn intent(ids: Vec<i64>, operation: MembershipOperation) -> Intent {
        Intent {
            slot: "account".into(),
            generation: 4,
            self_id: 42,
            folder_id: 8,
            revision: 0,
            peer_ids: ids,
            operation,
            excluded_ids: vec![],
            created: Instant::now(),
        }
    }
    fn facts_for(ids: &[i64]) -> HashMap<i64, Facts> {
        ids.iter()
            .map(|&id| {
                (
                    id,
                    Facts {
                        kind: "user",
                        ..Facts::default()
                    },
                )
            })
            .collect()
    }

    #[test]
    fn undo_revision_rejects_same_filter_after_add_remove_add_aba() {
        let mut receipts = Receipts::default();
        let first_add_revision = bump_revision(&mut receipts, "account", 4, 8);
        let receipt = Undo {
            intent: intent(vec![50], MembershipOperation::Add),
            revision: first_add_revision,
            before: filter(),
            after: {
                let mut after = filter();
                after.include_peers.push(user(50));
                after
            },
            delta: vec![],
        };
        // Removing 50 then adding it again recreates byte-for-byte the same
        // filter snapshot. The local epoch still distinguishes the new state.
        bump_revision(&mut receipts, "account", 4, 8);
        bump_revision(&mut receipts, "account", 4, 8);
        assert!(!undo_snapshot_matches(
            &receipt,
            &receipt.after,
            revision(&receipts, "account", 4, 8),
        ));
        assert!(undo_snapshot_matches(
            &receipt,
            &receipt.after,
            first_add_revision
        ));
    }

    #[test]
    fn expired_intents_and_undo_receipts_are_pruned_cleanly() {
        let mut receipts = Receipts::default();
        let mut old_intent = intent(vec![50], MembershipOperation::Add);
        old_intent.created = Instant::now() - Duration::from_secs(601);
        let mut fresh_intent = intent(vec![60], MembershipOperation::Add);
        fresh_intent.slot = "fresh-account".into();
        receipts
            .intents
            .insert("old-intent".into(), old_intent.clone());
        receipts
            .intents
            .insert("fresh-intent".into(), fresh_intent.clone());
        receipts.undo.insert(
            "old-undo".into(),
            Undo {
                intent: old_intent,
                revision: 1,
                before: filter(),
                after: filter(),
                delta: vec![],
            },
        );
        receipts.undo.insert(
            "fresh-undo".into(),
            Undo {
                intent: fresh_intent,
                revision: 2,
                before: filter(),
                after: filter(),
                delta: vec![],
            },
        );
        let old_epoch = Instant::now() - Duration::from_secs(601);
        receipts.revisions.insert(
            ("account".into(), 4, 8),
            Revision {
                value: 1,
                updated: old_epoch,
            },
        );
        receipts.revisions.insert(
            ("fresh-account".into(), 4, 8),
            Revision {
                value: 2,
                updated: old_epoch,
            },
        );
        receipts.revisions.insert(
            ("orphaned-account".into(), 9, 10),
            Revision {
                value: 3,
                updated: old_epoch,
            },
        );
        receipts.revisions.insert(
            ("in-flight-account".into(), 9, 10),
            Revision {
                value: 4,
                updated: Instant::now(),
            },
        );

        prune_expired(&mut receipts, Duration::from_secs(600));
        assert!(!receipts.intents.contains_key("old-intent"));
        assert!(receipts.intents.contains_key("fresh-intent"));
        assert!(!receipts.undo.contains_key("old-undo"));
        assert!(receipts.undo.contains_key("fresh-undo"));
        assert_eq!(revision(&receipts, "account", 4, 8), 0);
        assert_eq!(revision(&receipts, "fresh-account", 4, 8), 2);
        assert_eq!(revision(&receipts, "orphaned-account", 9, 10), 0);
        assert_eq!(revision(&receipts, "in-flight-account", 9, 10), 4);
        assert_eq!(receipts.revisions.len(), 2);
    }

    #[tokio::test]
    async fn per_slot_write_lock_serializes_same_slot_without_blocking_other_slot() {
        let guard_a = lock_slot_write("slot-test-a").await.unwrap();
        // Slot B must acquire immediately even while slot A is held.
        let guard_b = tokio::time::timeout(
            Duration::from_millis(200),
            lock_slot_write("slot-test-b"),
        )
        .await
        .expect("slot B should not be blocked by slot A")
        .unwrap();
        // A second waiter on slot A must block until guard_a drops.
        let mut slot_a_second = Box::pin(lock_slot_write("slot-test-a"));
        assert!(
            tokio::time::timeout(Duration::from_millis(40), &mut slot_a_second)
                .await
                .is_err(),
            "second write on slot A must wait for the first"
        );
        drop(guard_a);
        let guard_a2 = tokio::time::timeout(Duration::from_millis(200), slot_a_second)
            .await
            .expect("second write on slot A should proceed after drop")
            .unwrap();
        drop(guard_a2);
        drop(guard_b);
        // Pruning on next acquisition removes released entries.
        let _guard_c = lock_slot_write("slot-test-c").await.unwrap();
        let map = SLOT_FOLDER_WRITES.lock().unwrap();
        assert!(!map.contains_key("slot-test-a"));
        assert!(!map.contains_key("slot-test-b"));
        assert!(map.contains_key("slot-test-c"));
    }

    #[test]
    fn failed_or_uncertain_undo_keeps_retry_token_until_confirmation() {
        let mut receipts = Receipts::default();
        let intent = intent(vec![50], MembershipOperation::Add);
        let receipt = Undo {
            intent,
            revision: 7,
            before: filter(),
            after: filter(),
            delta: vec![],
        };
        receipts.undo.insert("retry-me".into(), receipt);

        finish_undo_attempt(&mut receipts, "retry-me", UndoAttempt::Failed);
        assert_eq!(receipts.undo["retry-me"].revision, 7);

        finish_undo_attempt(&mut receipts, "retry-me", UndoAttempt::Uncertain(8));
        assert_eq!(receipts.undo["retry-me"].revision, 8);
        assert!(receipts.undo.contains_key("retry-me"));

        finish_undo_attempt(&mut receipts, "retry-me", UndoAttempt::Confirmed);
        assert!(!receipts.undo.contains_key("retry-me"));
    }
    #[test]
    fn latest_pin_rules_title_and_order_survive_add() {
        let mut f = filter();
        f.pinned_peers.insert(0, user(40)); // pin happened after prepare
        f.groups = true;
        let before = f.clone();
        let i = intent(vec![40, 50, 10], MembershipOperation::Add);
        let unchanged = apply(
            &mut f,
            &i,
            &[user(40), user(50), user(10)],
            &facts_for(&i.peer_ids),
            false,
        )
        .unwrap();
        assert_eq!(unchanged, vec![40, 10]);
        assert!(f.pinned_peers == before.pinned_peers && f.exclude_peers == before.exclude_peers);
        assert!(f.title == before.title && f.groups && f.title_noanimate);
        assert!(f.include_peers == vec![user(10), user(20), user(50)]);
        let delta = changes(&before, &f, &i.peer_ids, 42);
        assert_eq!(delta.len(), 1);
        assert_eq!(delta[0].peer_id, 50);
    }
    #[test]
    fn changed_exclusions_require_new_preview_even_with_confirmation() {
        let mut f = filter();
        let i = intent(vec![30], MembershipOperation::Add);
        let before = f.clone();
        assert_eq!(
            apply(&mut f, &i, &[user(30)], &facts_for(&i.peer_ids), true)
                .unwrap_err()
                .code,
            "FOLDER_CONFLICT"
        );
        assert!(f == before);
    }
    #[test]
    fn exclusion_confirmation_and_undo_restore_only_own_positions() {
        let mut f = filter();
        let before = f.clone();
        let mut i = intent(vec![30, 50], MembershipOperation::Add);
        i.excluded_ids = vec![30];
        let facts = facts_for(&i.peer_ids);
        assert_eq!(
            apply(&mut f, &i, &[user(30), user(50)], &facts, false)
                .unwrap_err()
                .code,
            "FOLDER_CONFIRM_EXCLUSIONS"
        );
        assert!(f == before);
        apply(&mut f, &i, &[user(30), user(50)], &facts, true).unwrap();
        let delta = changes(&before, &f, &i.peer_ids, 42);
        assert_eq!(delta.len(), 2);
        let changed = delta.iter().map(|x| x.peer_id).collect();
        restore_selected(&mut f.include_peers, &before.include_peers, &changed, 42);
        restore_selected(&mut f.exclude_peers, &before.exclude_peers, &changed, 42);
        assert!(f == before);
    }
    #[test]
    fn remove_keeps_excluded_peer_unchanged_without_modifying_exclusions() {
        let mut f = filter();
        let before_exclude = f.exclude_peers.clone();
        let mut i = intent(vec![10, 30], MembershipOperation::Remove);
        i.excluded_ids = vec![30];
        let unchanged = apply(
            &mut f,
            &i,
            &[user(10), user(30)],
            &facts_for(&i.peer_ids),
            false,
        )
        .unwrap();
        assert_eq!(unchanged, vec![30]);
        assert_eq!(f.exclude_peers, before_exclude);
        assert_eq!(f.include_peers, vec![user(20)]);
    }

    #[test]
    fn removal_rejects_pin_or_rule_for_whole_group_without_mutating() {
        let mut f = filter();
        let before = f.clone();
        let i = intent(vec![10, 7], MembershipOperation::Remove);
        assert_eq!(
            apply(
                &mut f,
                &i,
                &[user(10), user(7)],
                &facts_for(&i.peer_ids),
                false
            )
            .unwrap_err()
            .code,
            "FOLDER_PINNED"
        );
        assert!(f == before);
        f.non_contacts = true;
        let before = f.clone();
        let i = intent(vec![10], MembershipOperation::Remove);
        assert_eq!(
            apply(&mut f, &i, &[user(10)], &facts_for(&i.peer_ids), false)
                .unwrap_err()
                .code,
            "FOLDER_RULE_MATCH"
        );
        assert!(f == before);
    }
    #[test]
    fn rules_do_not_add_redundant_explicit_membership() {
        let mut f = filter();
        f.non_contacts = true;
        let before = f.clone();
        let i = intent(vec![50], MembershipOperation::Add);
        assert_eq!(
            apply(&mut f, &i, &[user(50)], &facts_for(&i.peer_ids), false).unwrap(),
            vec![50]
        );
        assert!(f == before);
        f.exclude_archived = true;
        let mut facts = facts_for(&i.peer_ids);
        facts.get_mut(&50).unwrap().archived = true;
        apply(&mut f, &i, &[user(50)], &facts, false).unwrap();
        assert!(f.include_peers.last() == Some(&user(50)));
    }
    #[test]
    fn missing_and_system_folder_are_rejected_without_creation() {
        assert!(editable_filter(vec![], 8).is_err());
        assert!(editable_filter(vec![tl::enums::DialogFilter::Default], 0).is_err());
        assert!(editable_filter(vec![filter().into()], 9).is_err());
        assert!(editable_filter(vec![filter().into()], 8).is_ok());
    }
    #[test]
    fn stale_slot_generation_or_owner_cannot_reuse_intent() {
        let i = intent(vec![10], MembershipOperation::Add);
        assert!(same_identity("account", 4, 42, &i));
        assert!(!same_identity("other", 4, 42, &i));
        assert!(!same_identity("account", 5, 42, &i));
        assert!(!same_identity("account", 4, 43, &i));
    }
    #[test]
    fn telegram_limits_are_definite_errors_not_partial_success() {
        for code in [
            "FILTER_INCLUDE_TOO_MUCH",
            "FILTERS_TOO_MUCH",
            "PEERS_LIST_EMPTY",
            "CHAT_ADMIN_REQUIRED",
            "FLOOD_WAIT",
        ] {
            let error = UiError::new(code, "server rejected complete group");
            assert!(!ambiguous_error(&error));
            assert_eq!(error.code, code);
        }
        assert!(ambiguous_error(&UiError::new("NETWORK", "timeout")));
        let mut f = filter();
        let ids: Vec<_> = (100..301).collect();
        let i = intent(ids.clone(), MembershipOperation::Add);
        apply(
            &mut f,
            &i,
            &ids.iter().copied().map(user).collect::<Vec<_>>(),
            &facts_for(&ids),
            false,
        )
        .unwrap();
        assert_eq!(f.include_peers.len(), 203); // no invented local membership limit
    }
    #[test]
    fn unknown_peer_facts_abort_group_and_payload_rejects_extra_fields() {
        let mut f = filter();
        let before = f.clone();
        let i = intent(vec![50], MembershipOperation::Add);
        assert_eq!(
            apply(&mut f, &i, &[user(50)], &HashMap::new(), false)
                .unwrap_err()
                .code,
            "PEER_UNKNOWN"
        );
        assert!(f == before);
        assert!(
            serde_json::from_value::<FolderMembershipInput>(serde_json::json!({
                "folderId":8,"peerIds":[50],"operation":"add","include":[10]
            }))
            .is_err()
        );
    }
    #[test]
    fn readback_membership_requires_current_rule_facts() {
        let mut f = filter();
        f.non_contacts = true;
        f.exclude_read = true;
        let mut facts = facts_for(&[50]);
        facts.get_mut(&50).unwrap().unread = true;
        assert_eq!(membership_matches(&f, 50, 42, &facts), Some(true));
        facts.get_mut(&50).unwrap().unread = false;
        assert_eq!(membership_matches(&f, 50, 42, &facts), Some(false));
        assert_eq!(membership_matches(&f, 50, 42, &HashMap::new()), None);
        assert_eq!(membership_matches(&f, 10, 42, &HashMap::new()), Some(true));
        assert_eq!(membership_matches(&f, 7, 42, &HashMap::new()), Some(true));
        assert_eq!(membership_matches(&f, 30, 42, &HashMap::new()), Some(false));
    }

    #[test]
    fn noop_add_rechecks_rule_membership_for_single_and_bulk_selections() {
        for ids in [vec![50], vec![10, 7, 50, 51]] {
            let mut before = filter();
            before.non_contacts = true;
            before.exclude_read = true;
            before.exclude_muted = true;
            before.exclude_archived = true;
            let i = intent(ids.clone(), MembershipOperation::Add);
            let peers: Vec<_> = ids.iter().copied().map(user).collect();
            let mut stale_facts = facts_for(&ids);
            for fact in stale_facts.values_mut() {
                fact.unread = true;
            }
            let mut after = before.clone();
            assert_eq!(
                apply(&mut after, &i, &peers, &stale_facts, false).unwrap(),
                ids
            );
            assert!(changes(&before, &after, &ids, 42).is_empty());

            // Explicitly included/pinned peers need no rule facts. The final
            // rule-dependent peer must still be checked in a mixed selection.
            stale_facts.remove(&10);
            stale_facts.remove(&7);
            assert!(noop_membership_matches(&after, &i, &stale_facts));
            let changed_id = *ids.last().unwrap();
            for state in ["read", "muted", "archived"] {
                let mut fresh_facts = stale_facts.clone();
                let changed = fresh_facts.get_mut(&changed_id).unwrap();
                match state {
                    "read" => changed.unread = false,
                    "muted" => changed.muted = true,
                    "archived" => changed.archived = true,
                    _ => unreachable!(),
                }
                assert!(!noop_membership_matches(&after, &i, &fresh_facts));
                assert!(after == before);
            }
            stale_facts.remove(&changed_id);
            assert!(!noop_membership_matches(&after, &i, &stale_facts));
        }
    }

    #[test]
    fn noop_remove_rejects_a_chat_that_starts_matching_rules() {
        let mut before = filter();
        before.non_contacts = true;
        before.exclude_read = true;
        let mut i = intent(vec![30, 50], MembershipOperation::Remove);
        i.excluded_ids = vec![30];
        let mut stale_facts = facts_for(&i.peer_ids);
        let mut after = before.clone();
        assert_eq!(
            apply(&mut after, &i, &[user(30), user(50)], &stale_facts, false).unwrap(),
            i.peer_ids
        );
        assert!(changes(&before, &after, &i.peer_ids, 42).is_empty());
        stale_facts.remove(&30);
        assert!(noop_membership_matches(&after, &i, &stale_facts));
        stale_facts.get_mut(&50).unwrap().unread = true;
        assert!(!noop_membership_matches(&after, &i, &stale_facts));
        assert!(after == before);
    }

    #[test]
    fn noop_membership_preserves_explicit_pin_and_exclusion_precedence() {
        let mut f = filter();
        f.non_contacts = true;
        f.exclude_read = true;
        f.include_peers.push(user(30));
        f.pinned_peers.push(user(30));
        let no_facts = HashMap::new();
        assert!(noop_membership_matches(
            &f,
            &intent(vec![10, 7], MembershipOperation::Add),
            &no_facts,
        ));
        assert!(noop_membership_matches(
            &f,
            &intent(vec![30], MembershipOperation::Remove),
            &no_facts,
        ));
        for i in [
            intent(vec![30], MembershipOperation::Add),
            intent(vec![10, 7], MembershipOperation::Remove),
            intent(vec![50], MembershipOperation::Add),
        ] {
            assert!(!noop_membership_matches(&f, &i, &no_facts));
        }
    }
}

// Copyright 2020 - developers of the `grammers` project.
//
// Licensed under the Apache License, Version 2.0 <LICENSE-APACHE or
// https://www.apache.org/licenses/LICENSE-2.0> or the MIT license
// <LICENSE-MIT or https://opensource.org/licenses/MIT>, at your
// option. This file may not be copied, modified, or distributed
// except according to those terms.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use grammers_session::storages::ErasedSession;
use grammers_session::types::{PeerId, PeerInfo, UpdateState, UpdatesState};
use grammers_session::updates::{
    MessageBoxes, PrematureEndReason, State, UpdateAndPeers, UpdatesLike,
};
use grammers_tl_types::{self as tl, Deserializable};
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until, timeout_at};
use tracing::{info, trace, warn};

use crate::{
    InvocationError, SenderPoolHandle, UpdatesBatchMeta, UpdatesConfiguration, UpdatesSyncEvent,
};

// See https://core.telegram.org/method/updates.getChannelDifference.
const BOT_CHANNEL_DIFF_LIMIT: i32 = 100000;
const USER_CHANNEL_DIFF_LIMIT: i32 = 100;
/// Cap how long one stuck channel catch-up RPC may occupy the catch-up slot before yielding.
const CHANNEL_DIFF_TIMEOUT: Duration = Duration::from_secs(12);
/// Bound deferred socket packets waiting on an in-flight channel difference RPC.
const MAX_DEFERRED_CHANNEL_UPDATES: usize = 256;

struct QueuedBatch {
    payload: UpdateAndPeers,
    atomic: bool,
    state: UpdatesState,
}

struct InFlightChannelDiff {
    channel_id: i64,
    task: tokio::task::JoinHandle<Result<tl::enums::updates::ChannelDifference, InvocationError>>,
    deadline: Instant,
    deferred: VecDeque<UpdatesLike>,
}

impl Drop for InFlightChannelDiff {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct UpdatesReceiver {
    handle: SenderPoolHandle,
    session: Arc<ErasedSession>,
    message_box: MessageBoxes,
    updates: mpsc::Receiver<UpdatesLike>,
    buffer: VecDeque<QueuedBatch>,
    should_get_state: bool,
    sync_events: Option<mpsc::UnboundedSender<UpdatesSyncEvent>>,
    batch_meta: Option<mpsc::UnboundedSender<UpdatesBatchMeta>>,
    in_flight_channel_diff: Option<InFlightChannelDiff>,
}

fn update_touches_channel(update: &tl::enums::Update, channel_id: i64) -> bool {
    use tl::enums::Update as U;
    let peer_matches = |peer: &tl::enums::Peer| {
        matches!(peer, tl::enums::Peer::Channel(c) if c.channel_id == channel_id)
    };
    let msg_matches = |msg: &tl::enums::Message| match msg {
        tl::enums::Message::Message(m) => peer_matches(&m.peer_id),
        tl::enums::Message::Service(m) => peer_matches(&m.peer_id),
        tl::enums::Message::Empty(m) => m.peer_id.as_ref().is_some_and(peer_matches),
    };
    match update {
        U::NewChannelMessage(u) => msg_matches(&u.message),
        U::EditChannelMessage(u) => msg_matches(&u.message),
        U::DeleteChannelMessages(u) => u.channel_id == channel_id,
        U::ReadChannelInbox(u) => u.channel_id == channel_id,
        U::ReadChannelOutbox(u) => u.channel_id == channel_id,
        U::ChannelTooLong(u) => u.channel_id == channel_id,
        U::Channel(u) => u.channel_id == channel_id,
        U::ChannelMessageViews(u) => u.channel_id == channel_id,
        U::ChannelMessageForwards(u) => u.channel_id == channel_id,
        U::PinnedChannelMessages(u) => u.channel_id == channel_id,
        U::ChannelReadMessagesContents(u) => u.channel_id == channel_id,
        U::ChannelUserTyping(u) => u.channel_id == channel_id,
        U::ChannelAvailableMessages(u) => u.channel_id == channel_id,
        U::ChannelWebPage(u) => u.channel_id == channel_id,
        _ => false,
    }
}

fn updates_touches_channel(u: &tl::enums::Updates, channel_id: i64) -> bool {
    match u {
        tl::enums::Updates::TooLong => true,
        tl::enums::Updates::UpdateShortMessage(_)
        | tl::enums::Updates::UpdateShortChatMessage(_)
        | tl::enums::Updates::UpdateShortSentMessage(_) => false,
        tl::enums::Updates::UpdateShort(s) => update_touches_channel(&s.update, channel_id),
        tl::enums::Updates::Updates(u) => u
            .updates
            .iter()
            .any(|item| update_touches_channel(item, channel_id)),
        tl::enums::Updates::Combined(u) => u
            .updates
            .iter()
            .any(|item| update_touches_channel(item, channel_id)),
    }
}

fn updates_like_touches_channel(updates: &UpdatesLike, channel_id: i64) -> bool {
    match updates {
        UpdatesLike::ConnectionClosed => true,
        UpdatesLike::AffectedMessages(_)
        | UpdatesLike::ChatInviteJoinResult(_)
        | UpdatesLike::ShortSentMessage { .. }
        | UpdatesLike::MalformedUpdates => false,
        UpdatesLike::AffectedChannelMessages { channel_id: cid, .. } => *cid == channel_id,
        UpdatesLike::InvitedUsers(u) => updates_touches_channel(&u.updates, channel_id),
        UpdatesLike::Updates(u) => updates_touches_channel(u, channel_id),
    }
}

async fn prepare_channel_difference(
    mut request: tl::functions::updates::GetChannelDifference,
    session: Arc<ErasedSession>,
    message_box: &mut MessageBoxes,
) -> Result<
    Option<tl::functions::updates::GetChannelDifference>,
    Box<dyn std::error::Error + Send + Sync>,
> {
    let id = match &request.channel {
        tl::enums::InputChannel::Channel(channel) => PeerId::channel_unchecked(channel.channel_id),
        _ => unreachable!(),
    };

    if let Some(PeerInfo::Channel {
        id,
        auth: Some(auth),
        ..
    }) = session.peer(id).await?
    {
        request.channel = tl::enums::InputChannel::Channel(tl::types::InputChannel {
            channel_id: id,
            access_hash: auth.hash(),
        });
        request.limit = if session
            .peer(PeerId::self_user())
            .await?
            .map(|user| match user {
                PeerInfo::User { bot, .. } => bot.unwrap_or(false),
                _ => false,
            })
            .unwrap_or(false)
        {
            BOT_CHANNEL_DIFF_LIMIT
        } else {
            USER_CHANNEL_DIFF_LIMIT
        };
        trace!(?request, "requesting");
        Ok(Some(request))
    } else {
        warn!(
            channel_id = ?id,
            "cannot getChannelDifference as we're missing its hash; deferring until peer metadata refreshes",
        );
        // Missing local access hash is a retryable metadata gap, not a ban.
        message_box.end_channel_difference(PrematureEndReason::TemporaryServerIssues);
        Ok(None)
    }
}

impl UpdatesReceiver {
    pub async fn create(
        handle: SenderPoolHandle,
        session: Arc<ErasedSession>,
        updates: mpsc::Receiver<UpdatesLike>,
        configuration: UpdatesConfiguration,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let loaded_state = if configuration.catch_up {
            session.updates_state().await?
        } else {
            UpdatesState::default()
        };
        let missing_account_pts = loaded_state.pts == 0;
        let message_box = if configuration.catch_up {
            MessageBoxes::load(loaded_state)
        } else {
            // If the user doesn't want to bother with catching up on previous update, start with
            // pristine state instead.
            MessageBoxes::new()
        };
        // Bootstrap account-level pts independently of whether channel pts entries exist (#010).
        // Don't bother getting pristine update state if we're not logged in.
        let should_get_state =
            missing_account_pts && session.peer(PeerId::self_user()).await?.is_some();

        Ok(UpdatesReceiver {
            handle,
            session,
            message_box,
            updates,
            buffer: VecDeque::new(),
            should_get_state,
            sync_events: configuration.sync_events,
            batch_meta: configuration.batch_meta,
            in_flight_channel_diff: None,
        })
    }

    fn emit_sync(&self, event: UpdatesSyncEvent) {
        if let Some(tx) = &self.sync_events {
            let _ = tx.send(event);
        }
    }

    fn emit_batch_meta(&self, count: usize, atomic: bool, state: UpdatesState) {
        if let Some(tx) = &self.batch_meta {
            let _ = tx.send(UpdatesBatchMeta {
                count,
                atomic,
                state,
            });
        }
    }

    fn apply_fresh_account_state(&mut self, state: tl::types::updates::State) -> UpdatesState {
        // If a channel difference RPC was in flight, cancel it before rebuilding `message_box`
        // so `channel_in_diff()` ordering cannot drift out of sync with the task.
        let deferred = self
            .in_flight_channel_diff
            .take()
            .map(|mut in_flight| std::mem::take(&mut in_flight.deferred));
        let mut merged = self.message_box.session_state();
        merged.pts = state.pts;
        merged.qts = state.qts;
        merged.date = state.date;
        merged.seq = state.seq;
        if self.message_box.is_empty() {
            self.message_box.set_state(state);
        } else {
            // Preserve all previously tracked channel cursors while bootstrapping Common/Secondary.
            self.message_box = MessageBoxes::load(merged.clone());
        }
        if let Some(packets) = deferred {
            for pkt in packets {
                self.process_socket_updates_sync(pkt);
            }
        }
        self.message_box.session_state()
    }

    fn abort_in_flight_channel_diff(&mut self, extra: Option<UpdatesLike>) {
        if let Some(mut aborted) = self.in_flight_channel_diff.take() {
            let channel_id = aborted.channel_id;
            warn!(
                channel_id,
                deferred = aborted.deferred.len(),
                "deferred channel update buffer full; aborting channel diff to preserve updates"
            );
            let deferred = std::mem::take(&mut aborted.deferred);
            drop(aborted);
            self.message_box
                .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
            for pkt in deferred {
                self.process_socket_updates_sync(pkt);
            }
        }
        if let Some(pkt) = extra {
            self.process_socket_updates_sync(pkt);
        }
    }

    fn finish_channel_diff(
        &mut self,
        mut in_flight: InFlightChannelDiff,
        outcome: Result<Result<tl::enums::updates::ChannelDifference, InvocationError>, tokio::task::JoinError>,
    ) -> Result<(), InvocationError> {
        let channel_id = in_flight.channel_id;
        let deferred = std::mem::take(&mut in_flight.deferred);
        match outcome {
            Ok(Ok(response)) => {
                let (updates, users, chats) = self.message_box.apply_channel_difference(response);
                let state = self.message_box.session_state();
                if updates.is_empty() {
                    self.emit_sync(UpdatesSyncEvent::SyncAlive { state });
                } else {
                    self.extend_update_queue(updates, users, chats, true, state);
                }
            }
            Ok(Err(e)) if e.is("PERSISTENT_TIMESTAMP_OUTDATED") => {
                warn!(
                    channel_id,
                    "Getting difference for channel updates caused PersistentTimestampOutdated; ending getting difference prematurely until server issues are resolved"
                );
                self.message_box
                    .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
            }
            Ok(Err(e)) if e.is("CHANNEL_PRIVATE") => {
                info!(
                    channel_id,
                    "Account is now banned so we can no longer fetch updates for channel",
                );
                self.message_box
                    .end_channel_difference(PrematureEndReason::Banned);
            }
            Ok(Err(InvocationError::Rpc(rpc_error))) if rpc_error.code == 500 => {
                warn!(channel_id, "Telegram is having internal issues: {:#?}", rpc_error);
                self.message_box
                    .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
            }
            Ok(Err(e @ InvocationError::Rpc(_))) => {
                warn!(channel_id, "channel difference RPC failed: {e}; deferring channel");
                self.message_box
                    .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
            }
            Ok(Err(e)) => {
                self.message_box
                    .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
                for pkt in deferred {
                    self.process_socket_updates_sync(pkt);
                }
                return Err(e);
            }
            Err(_) => {
                warn!(channel_id, "channel difference task aborted/cancelled; deferring channel");
                self.message_box
                    .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
            }
        }
        for pkt in deferred {
            self.process_socket_updates_sync(pkt);
        }
        Ok(())
    }

    /// Pops an updates from the queue, waiting for an updates to arrive first if the queue is empty.
    pub async fn next(
        &mut self,
    ) -> Result<
        (
            Vec<(tl::enums::Update, State)>,
            Vec<tl::enums::User>,
            Vec<tl::enums::Chat>,
        ),
        InvocationError,
    > {
        if self.should_get_state {
            match self.invoke(&tl::functions::updates::GetState {}).await {
                Ok(tl::enums::updates::State::State(state)) => {
                    self.should_get_state = false;
                    let merged = self.apply_fresh_account_state(state);
                    self.session
                        .set_update_state(UpdateState::All(merged.clone()))
                        .await?;
                    self.emit_sync(UpdatesSyncEvent::SyncAlive { state: merged });
                }
                Err(err @ (InvocationError::Io(_) | InvocationError::Dropped(_))) => {
                    // Transient transport failure: keep should_get_state = true so reconnect retries.
                    return Err(err);
                }
                Err(_err) => {
                    self.should_get_state = false;
                    // The account may no longer actually be logged in, or it can rarely fail.
                    // `message_box` will try to correct its state as updates arrive.
                }
            }
        }

        let channel_diff_sleep = sleep_until(Instant::now());
        tokio::pin!(channel_diff_sleep);

        loop {
            if let Some(batch) = self.buffer.pop_front() {
                if !batch.payload.0.is_empty() {
                    self.emit_batch_meta(batch.payload.0.len(), batch.atomic, batch.state);
                    return Ok(batch.payload);
                }
            }

            // Drain any already-queued live socket packets before initiating channel catch-up
            // so incoming private/group messages are never starved behind a channel backlog (#012).
            loop {
                match self.updates.try_recv() {
                    Ok(pkt) => {
                        if let Some(in_flight) = self.in_flight_channel_diff.as_mut() {
                            if updates_like_touches_channel(&pkt, in_flight.channel_id) {
                                if in_flight.deferred.len() < MAX_DEFERRED_CHANNEL_UPDATES {
                                    in_flight.deferred.push_back(pkt);
                                    continue;
                                }
                                self.abort_in_flight_channel_diff(Some(pkt));
                                if !self.buffer.is_empty() {
                                    break;
                                }
                                continue;
                            }
                        }
                        self.process_socket_updates_sync(pkt);
                        if !self.buffer.is_empty() {
                            break;
                        }
                    }
                    Err(mpsc::error::TryRecvError::Empty) => break,
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        return Err(InvocationError::Dropped("updates channel was closed"));
                    }
                }
            }
            if !self.buffer.is_empty() {
                continue;
            }

            let deadline = self.message_box.check_deadlines(); // first, as it might trigger differences
            let get_diff = self.message_box.get_difference();

            if let Some(request) = get_diff {
                let response = self.invoke(&request).await?;
                let is_too_long = matches!(response, tl::enums::updates::Difference::TooLong(_));
                let (updates, users, chats) = self.message_box.apply_difference(response);
                if is_too_long {
                    if let Ok(tl::enums::updates::State::State(fresh)) =
                        self.invoke(&tl::functions::updates::GetState {}).await
                    {
                        let merged = self.apply_fresh_account_state(fresh);
                        let _ = self
                            .session
                            .set_update_state(UpdateState::All(merged.clone()))
                            .await;
                        self.emit_sync(UpdatesSyncEvent::DifferenceTooLong { state: merged });
                    } else {
                        self.emit_sync(UpdatesSyncEvent::DifferenceTooLong {
                            state: self.message_box.session_state(),
                        });
                    }
                } else if updates.is_empty() {
                    self.emit_sync(UpdatesSyncEvent::SyncAlive {
                        state: self.message_box.session_state(),
                    });
                } else {
                    let state = self.message_box.session_state();
                    self.extend_update_queue(updates, users, chats, true, state);
                }
                continue;
            }

            if self.in_flight_channel_diff.is_none() {
                let prepared = match self.message_box.get_channel_difference() {
                    Some(gd) => {
                        prepare_channel_difference(
                            gd,
                            Arc::clone(&self.session),
                            &mut self.message_box,
                        )
                        .await?
                    }
                    None => None,
                };
                if let Some(request) = prepared {
                    let channel_id = match &request.channel {
                        tl::enums::InputChannel::Channel(c) => c.channel_id,
                        _ => unreachable!(),
                    };
                    let handle = self.handle.clone();
                    let dc_id = self.session.home_dc_id()?;
                    let body = tl::Serializable::to_bytes(&request);
                    let task = tokio::spawn(async move {
                        handle.do_invoke_in_dc(dc_id, body).await.and_then(|resp| {
                            tl::enums::updates::ChannelDifference::from_bytes(&resp)
                                .map_err(|e| e.into())
                        })
                    });
                    self.in_flight_channel_diff = Some(InFlightChannelDiff {
                        channel_id,
                        task,
                        deadline: Instant::now() + CHANNEL_DIFF_TIMEOUT,
                        deferred: VecDeque::new(),
                    });
                }
            }

            if let Some(in_flight) = self.in_flight_channel_diff.as_mut() {
                let channel_deadline = in_flight.deadline;
                if channel_diff_sleep.deadline() != channel_deadline {
                    channel_diff_sleep.as_mut().reset(channel_deadline);
                }
                enum SelectOutcome {
                    RpcDone(Result<Result<tl::enums::updates::ChannelDifference, InvocationError>, tokio::task::JoinError>),
                    TimedOut,
                    Socket(Option<UpdatesLike>),
                }
                let outcome = tokio::select! {
                    pkt = self.updates.recv() => SelectOutcome::Socket(pkt),
                    res = &mut in_flight.task => SelectOutcome::RpcDone(res),
                    _ = &mut channel_diff_sleep => SelectOutcome::TimedOut,
                };
                match outcome {
                    SelectOutcome::Socket(Some(pkt)) => {
                        if updates_like_touches_channel(&pkt, in_flight.channel_id) {
                            if in_flight.deferred.len() < MAX_DEFERRED_CHANNEL_UPDATES {
                                in_flight.deferred.push_back(pkt);
                            } else {
                                self.abort_in_flight_channel_diff(Some(pkt));
                            }
                        } else {
                            self.process_socket_updates_sync(pkt);
                        }
                        continue;
                    }
                    SelectOutcome::Socket(None) => {
                        return Err(InvocationError::Dropped("updates channel was closed"));
                    }
                    SelectOutcome::RpcDone(res) => {
                        let done = self.in_flight_channel_diff.take().unwrap();
                        self.finish_channel_diff(done, res)?;
                        continue;
                    }
                    SelectOutcome::TimedOut => {
                        let mut timed_out = self.in_flight_channel_diff.take().unwrap();
                        let channel_id = timed_out.channel_id;
                        warn!(
                            channel_id,
                            timeout_secs = CHANNEL_DIFF_TIMEOUT.as_secs(),
                            "getChannelDifference timed out; deferring channel to unblock catch-up"
                        );
                        let deferred = std::mem::take(&mut timed_out.deferred);
                        drop(timed_out);
                        self.message_box
                            .end_channel_difference(PrematureEndReason::TemporaryServerIssues);
                        for pkt in deferred {
                            self.process_socket_updates_sync(pkt);
                        }
                        continue;
                    }
                }
            }

            match timeout_at(deadline.into(), self.updates.recv()).await {
                Ok(Some(updates)) => self.process_socket_updates_sync(updates),
                Ok(None) => break Err(InvocationError::Dropped("updates channel was closed")),
                Err(_) => {}
            }
        }
    }

    /// Synchronize the updates state to the session.
    ///
    /// This is **not** automatically done on drop.
    pub async fn sync_update_state(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if self.message_box.is_empty() {
            return Ok(());
        }
        self.session
            .set_update_state(UpdateState::All(self.message_box.session_state()))
            .await?;
        Ok(())
    }

    async fn invoke<R: tl::RemoteCall>(&self, request: &R) -> Result<R::Return, InvocationError> {
        let dc_id = self.session.home_dc_id()?;
        self.handle
            .do_invoke_in_dc(dc_id, request.to_bytes())
            .await
            .and_then(|body| R::Return::from_bytes(&body).map_err(|e| e.into()))
    }

    fn process_socket_updates_sync(&mut self, updates: UpdatesLike) {
        if let Ok((updates, users, chats)) = self.message_box.process_updates(updates) {
            if !updates.is_empty() {
                let state = self.message_box.session_state();
                self.extend_update_queue(updates, users, chats, false, state);
            }
        }
    }

    fn extend_update_queue(
        &mut self,
        updates: Vec<(tl::enums::Update, State)>,
        users: Vec<tl::enums::User>,
        chats: Vec<tl::enums::Chat>,
        atomic: bool,
        state: UpdatesState,
    ) {
        self.buffer.push_back(QueuedBatch {
            payload: (updates, users, chats),
            atomic,
            state,
        });
    }
}

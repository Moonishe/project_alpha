// Copyright 2020 - developers of the `grammers` project.
//
// Licensed under the Apache License, Version 2.0 <LICENSE-APACHE or
// https://www.apache.org/licenses/LICENSE-2.0> or the MIT license
// <LICENSE-MIT or https://opensource.org/licenses/MIT>, at your
// option. This file may not be copied, modified, or distributed
// except according to those terms.

use std::collections::{HashMap, VecDeque};
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6};
use std::num::NonZeroU32;
use std::ops::{ControlFlow, Deref};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use std::{fmt, panic};

use bytes::Bytes;
use grammers_mtproto::{MAX_REQUEST_SIZE, mtp, transport};
use grammers_session::Session;
use grammers_session::storages::{ErasedSession, erase};
use grammers_session::types::DcOption;
use grammers_session::updates::UpdatesLike;
use grammers_tl_types::{self as tl, Deserializable, enums};
use tokio::task::AbortHandle;
use tokio::{
    sync::{Notify, mpsc, oneshot},
    task::JoinSet,
    time::sleep,
};
use tracing::{debug, info, warn};

use crate::configuration::{ConnectionParams, RetryContext, SaltStore};
use crate::errors::{InvocationError, ReadError};
use crate::{Sender, ServerAddr, connect, connect_with_auth_and_salt};

const IDLE_NON_HOME_DC_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_PENDING_UPDATES: usize = 2048;

type InvokeResponse = Vec<u8>;

enum Request {
    Invoke {
        dc_id: i32,
        body: Bytes,
        tx: oneshot::Sender<Result<InvokeResponse, InvocationError>>,
    },
    CheckRetry {
        error: InvocationError,
        fail_count: NonZeroU32,
        slept_so_far: Duration,
        tx: oneshot::Sender<ControlFlow<InvocationError, Duration>>,
    },
    Disconnect {
        dc_id: i32,
    },
    Quit,
}

struct Rpc {
    body: Bytes,
    tx: oneshot::Sender<Result<InvokeResponse, InvocationError>>,
}

struct ConnectionInfo {
    dc_id: i32,
    rpc_tx: mpsc::UnboundedSender<Rpc>,
    abort_handle: AbortHandle,
}

/// A fat [`SenderPoolHandle`] with additional metadata from its attached [`SenderPoolRunner`].
#[derive(Clone)]
pub struct SenderPoolFatHandle {
    /// The inner thin handle that self can be derefed into.
    ///
    /// The rest of fields can be dropped if they are no longer needed.
    pub thin: SenderPoolHandle,
    /// The session in use by the attached [`SenderPoolRunner`].
    ///
    /// The runner will read and persist datacenter options in it.
    pub session: Arc<ErasedSession>,
    /// Developer's [Application Identifier](https://core.telegram.org/myapp).
    ///
    /// The [`SenderPoolRunner`] will make use of this value when it needs
    /// to invoke [`tl::functions::InitConnection`] after creating a new connection.
    pub api_id: i32,
}

/// Cheaply cloneable handle to interact with its [`SenderPoolRunner`].
#[derive(Clone)]
pub struct SenderPoolHandle(mpsc::UnboundedSender<Request>);

/// Builder to configure the runner to drive I/O and linked handles.
pub struct SenderPool {
    /// The single mutable instance responsible for driving I/O.
    ///
    /// Connections are created on-demand, so any errors while the pool
    /// is running can only be retrieved with one of the [`SenderPool::handle`]s.
    pub runner: SenderPoolRunner,
    /// Starting fat handle attached to the [`SenderPool::runner`].
    ///
    /// Handles are the only way to interact with the runner once it's running.
    pub handle: SenderPoolFatHandle,
    /// The single mutable channel through which updates received
    /// from the network by the [`SenderPool::runner`] are delivered.
    ///
    /// Update handling must be processed in a sequential manner,
    /// so this is a separate instance with no way to clone it.
    pub updates: mpsc::Receiver<UpdatesLike>,
}

struct OpenedConnection {
    dc_option: DcOption,
    sender: Sender<Box<dyn transport::Transport + Send>, mtp::Encrypted>,
    remote_config: tl::types::Config,
}

struct PendingConnect {
    rpcs: VecDeque<Rpc>,
    generation: u64,
    abort_handle: AbortHandle,
}

/// Manages and runs a pool of zero or more [`Sender`]s.
///
/// Use [`SenderPool::new`] to create an instance of this type and associated channels.
pub struct SenderPoolRunner {
    session: Arc<ErasedSession>,
    api_id: i32,
    connection_params: Arc<ConnectionParams>,
    request_rx: mpsc::UnboundedReceiver<Request>,
    updates_tx: mpsc::Sender<UpdatesLike>,
    resync_pending: Arc<AtomicBool>,
    resync_notify: Arc<Notify>,
    connections: Vec<ConnectionInfo>,
    connection_pool: JoinSet<Result<(), ReadError>>,
    pending_connects: HashMap<i32, PendingConnect>,
    connect_tasks: JoinSet<(i32, u64, Result<OpenedConnection, InvocationError>)>,
    next_connect_gen: u64,
}

fn request_resync(resync_pending: &AtomicBool, resync_notify: &Notify) {
    resync_pending.store(true, Ordering::Release);
    resync_notify.notify_one();
}

impl Deref for SenderPoolFatHandle {
    type Target = SenderPoolHandle;

    fn deref(&self) -> &Self::Target {
        &self.thin
    }
}

impl SenderPoolHandle {
    /// Communicate with the running [`SenderPoolRunner`] instance
    /// to invoke the request in the specified datacenter.
    pub async fn invoke_in_dc<R: tl::RemoteCall>(
        &self,
        dc_id: i32,
        request: &R,
    ) -> Result<R::Return, InvocationError> {
        self.do_invoke_in_dc(dc_id, request.to_bytes())
            .await
            .and_then(|body| R::Return::from_bytes(&body).map_err(|e| e.into()))
    }

    /// Communicate with the running [`SenderPoolRunner`] instance
    /// to invoke the serialized request body in the specified datacenter.
    pub async fn raw_invoke_in_dc(
        &self,
        dc_id: i32,
        body: Vec<u8>,
    ) -> Result<InvokeResponse, InvocationError> {
        self.raw_invoke_bytes_in_dc(dc_id, body.into()).await
    }

    async fn raw_invoke_bytes_in_dc(
        &self,
        dc_id: i32,
        body: Bytes,
    ) -> Result<InvokeResponse, InvocationError> {
        if body.len() > MAX_REQUEST_SIZE {
            return Err(InvocationError::Dropped("request body is too large"));
        }

        let (tx, rx) = oneshot::channel();
        self.0
            .send(Request::Invoke { dc_id, body, tx })
            .map_err(|_| InvocationError::Dropped("SenderPoolRunner was dropped at send"))?;
        rx.await
            .map_err(|_| InvocationError::Dropped("SenderPoolRunner was dropped during receive"))?
    }

    /// Communicate with the running [`SenderPoolRunner`] instance
    /// to drop any active connections to the given datacenter.
    ///
    /// Has no effect if there was no connection to the datacenter.
    ///
    /// This is useful after datacenter migrations during sign in,
    /// when the old connection is known to not be needed anymore.
    pub fn disconnect_from_dc(&self, dc_id: i32) -> bool {
        self.0.send(Request::Disconnect { dc_id }).is_ok()
    }

    /// Communicate with the running [`SenderPoolRunner`] instance
    /// to drop all active connections and gracefully stop running.
    pub fn quit(&self) -> bool {
        self.0.send(Request::Quit).is_ok()
    }

    /// do [`Self::raw_invoke_in_dc`] with [`Self::check_retry`]
    pub(crate) async fn do_invoke_in_dc(
        &self,
        dc_id: i32,
        request_body: Vec<u8>,
    ) -> Result<Vec<u8>, InvocationError> {
        let request_body = Bytes::from(request_body);
        let mut fail_count = NonZeroU32::new(1).unwrap();
        let mut slept_so_far = Duration::default();

        loop {
            match self
                .raw_invoke_bytes_in_dc(dc_id, request_body.clone())
                .await
            {
                Ok(response) => break Ok(response),
                Err(e) => {
                    let error_info = format!("{}", e);
                    match self.check_retry(e, fail_count, slept_so_far).await {
                        ControlFlow::Continue(delay) => {
                            info!(?delay, "sleeping on {} before retrying", error_info);
                            sleep(delay).await;
                            fail_count = fail_count.saturating_add(1);
                            slept_so_far += delay;
                            continue;
                        }
                        ControlFlow::Break(final_error) => break Err(final_error),
                    }
                }
            }
        }
    }

    /// Communicate with the running [`SenderPoolRunner`] instance
    /// to check whether the request needs to retry.
    async fn check_retry(
        &self,
        error: InvocationError,
        fail_count: NonZeroU32,
        slept_so_far: Duration,
    ) -> ControlFlow<InvocationError, Duration> {
        let (tx, rx) = oneshot::channel();
        if self
            .0
            .send(Request::CheckRetry {
                error,
                fail_count,
                slept_so_far,
                tx,
            })
            .is_err()
        {
            return ControlFlow::Break(InvocationError::Dropped(
                "SenderPoolRunner was dropped during retry at send",
            ));
        }

        match rx.await {
            Ok(flow) => flow,
            Err(_) => ControlFlow::Break(InvocationError::Dropped(
                "SenderPooLRunner was dropped during retry during receive",
            )),
        }
    }
}

impl SenderPool {
    /// Creates a new sender pool instance with default configuration,
    /// attached to the given session and using the provided
    /// [Application Identifier](https://core.telegram.org/myapp)
    /// belonging to the developer.
    ///
    /// Session instance **should not** be reused by multiple pools at the same time.
    /// The session instance will only be used to query datacenter options and persist
    /// any permanent Authorization Keys generated for previously-unconncected datacenters.
    pub fn new<S>(session: Arc<S>, api_id: i32) -> Self
    where
        S: Session + Sized,
        S::Error: std::error::Error + Send + Sync + 'static,
    {
        Self::with_configuration(session, api_id, Default::default())
    }

    /// Creates a new sender pool with non-[`ConnectionParams::default`] configuration.
    pub fn with_configuration<S>(
        session: Arc<S>,
        api_id: i32,
        connection_params: ConnectionParams,
    ) -> Self
    where
        S: Session + Sized,
        S::Error: std::error::Error + Send + Sync + 'static,
    {
        let session = erase(session);
        let (request_tx, request_rx) = mpsc::unbounded_channel();
        let (updates_tx, updates_rx) =
            mpsc::channel(connection_params.updates_channel_capacity.get());

        Self {
            runner: SenderPoolRunner {
                session: Arc::clone(&session),
                api_id,
                connection_params: Arc::new(connection_params),
                request_rx,
                updates_tx,
                resync_pending: Arc::new(AtomicBool::new(false)),
                resync_notify: Arc::new(Notify::new()),
                connections: Vec::new(),
                connection_pool: JoinSet::new(),
                pending_connects: HashMap::new(),
                connect_tasks: JoinSet::new(),
                next_connect_gen: 0,
            },
            handle: SenderPoolFatHandle {
                thin: SenderPoolHandle(request_tx),
                session: Arc::clone(&session),
                api_id,
            },
            updates: updates_rx,
        }
    }
}

impl SenderPoolRunner {
    /// Run the sender pool until [`SenderPoolHandle::quit`] is called or the returned future is dropped.
    ///
    /// Connections will be initiated on-demand whenever the first request to a datacenter is made.
    pub async fn run(mut self) {
        // Dedicated pool-owned task retains its FIFO waiter position on `updates_tx.reserve()`
        // across RPC/connection iterations so active traffic can never starve ConnectionClosed.
        // Wrapped in AbortOnDrop so aborting/dropping SenderPoolRunner::run immediately tears down
        // the helper and releases its clone of `updates_tx` (closing the updates receiver).
        struct AbortOnDrop(tokio::task::JoinHandle<()>);
        impl Drop for AbortOnDrop {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let resync_tx = self.updates_tx.clone();
        let resync_pending = Arc::clone(&self.resync_pending);
        let resync_notify = Arc::clone(&self.resync_notify);
        let resync_task = AbortOnDrop(tokio::spawn(async move {
            loop {
                while !resync_pending.load(Ordering::Acquire) {
                    tokio::select! {
                        _ = resync_notify.notified() => {}
                        _ = resync_tx.closed() => return,
                    }
                }
                let Ok(permit) = resync_tx.reserve().await else {
                    resync_pending.store(false, Ordering::Release);
                    break;
                };
                if resync_pending.swap(false, Ordering::AcqRel) {
                    permit.send(UpdatesLike::ConnectionClosed);
                }
            }
        }));

        loop {
            tokio::select! {
                biased;
                completion = self.connection_pool.join_next(), if !self.connection_pool.is_empty() => {
                    if let Err(err) = completion.unwrap()
                        && let Ok(reason) = err.try_into_panic()
                    {
                        panic::resume_unwind(reason);
                    }
                    self.connections
                        .retain(|connection| !connection.abort_handle.is_finished());
                }
                connect_done = self.connect_tasks.join_next_with_id(), if !self.connect_tasks.is_empty() => {
                    match connect_done.unwrap() {
                        Ok((task_id, (dc_id, generation, result))) => {
                            let is_current = self
                                .pending_connects
                                .get(&dc_id)
                                .is_some_and(|p| p.generation == generation && p.abort_handle.id() == task_id);
                            if !is_current {
                                continue;
                            }
                            let pending = self.pending_connects.remove(&dc_id).unwrap();
                            match result {
                                Ok(opened) => self.install_connection(dc_id, opened, pending.rpcs).await,
                                Err(err) => fail_pending_connect(pending.rpcs, err),
                            }
                        }
                        Err(join_err) => {
                            let task_id = join_err.id();
                            if let Some(dc_id) = self
                                .pending_connects
                                .iter()
                                .find_map(|(&dc_id, p)| (p.abort_handle.id() == task_id).then_some(dc_id))
                            {
                                let pending = self.pending_connects.remove(&dc_id).unwrap();
                                if let Ok(reason) = join_err.try_into_panic() {
                                    fail_pending_connect(pending.rpcs, InvocationError::Dropped("connect task panicked"));
                                    panic::resume_unwind(reason);
                                }
                                fail_pending_connect(pending.rpcs, InvocationError::Dropped("connect task cancelled"));
                            }
                        }
                    }
                }
                request = self.request_rx.recv() => {
                    let flow = if let Some(request) = request {
                        self.process_request(request)
                    } else {
                        ControlFlow::Break(())
                    };
                    match flow {
                        ControlFlow::Continue(_) => continue,
                        ControlFlow::Break(_) => break,
                    }
                }
            }
        }

        drop(resync_task);
        self.request_rx.close();
        self.connect_tasks.abort_all();
        for (_, pending) in self.pending_connects.drain() {
            fail_pending_connect(pending.rpcs, InvocationError::Dropped("sender pool stopped"));
        }
        self.connections.clear(); // drop all channels to cause the `run_sender` loops to stop
        while self.connect_tasks.join_next().await.is_some() {}
        while let Some(res) = self.connection_pool.join_next().await {
            if let Err(err) = res {
                if !err.is_cancelled() {
                    debug!("sender task failed during shutdown: {err}");
                }
            }
        }
    }

    fn process_request(&mut self, request: Request) -> ControlFlow<()> {
        match request {
            Request::Invoke { dc_id, body, tx } => {
                self.connections
                    .retain(|c| !c.rpc_tx.is_closed() && !c.abort_handle.is_finished());
                let mut rpc = Rpc { body, tx };
                if let Some(idx) = self.connections.iter().position(|c| c.dc_id == dc_id) {
                    match self.connections[idx].rpc_tx.send(rpc) {
                        Ok(()) => return ControlFlow::Continue(()),
                        Err(mpsc::error::SendError(unsent)) => {
                            rpc = unsent;
                            self.connections.swap_remove(idx).abort_handle.abort();
                        }
                    }
                }
                if let Some(pending) = self.pending_connects.get_mut(&dc_id) {
                    pending.rpcs.push_back(rpc);
                    return ControlFlow::Continue(());
                }
                let generation = self.next_connect_gen;
                self.next_connect_gen = generation.wrapping_add(1);
                let session = Arc::clone(&self.session);
                let params = Arc::clone(&self.connection_params);
                let api_id = self.api_id;
                let abort_handle = self.connect_tasks.spawn(async move {
                    let result = match session.dc_option(dc_id) {
                        Ok(Some(dc_option)) => open_connection(dc_option, api_id, params).await,
                        Ok(None) => Err(InvocationError::InvalidDc),
                        Err(e) => Err(InvocationError::Session(e)),
                    };
                    (dc_id, generation, result)
                });
                self.pending_connects.insert(
                    dc_id,
                    PendingConnect {
                        rpcs: VecDeque::from([rpc]),
                        generation,
                        abort_handle,
                    },
                );
                ControlFlow::Continue(())
            }
            Request::CheckRetry {
                error,
                fail_count,
                slept_so_far,
                tx,
            } => {
                let retry_context = RetryContext {
                    fail_count,
                    slept_so_far,
                    error,
                };
                let flow = match self
                    .connection_params
                    .retry_policy
                    .should_retry(&retry_context)
                {
                    ControlFlow::Continue(delay) => ControlFlow::Continue(delay),
                    ControlFlow::Break(()) => ControlFlow::Break(retry_context.error),
                };
                let _ = tx.send(flow);
                ControlFlow::Continue(())
            }
            Request::Disconnect { dc_id } => {
                if let Some(pending) = self.pending_connects.remove(&dc_id) {
                    pending.abort_handle.abort();
                    fail_pending_connect(
                        pending.rpcs,
                        InvocationError::Dropped("disconnected while connecting"),
                    );
                }
                self.connections.retain(|connection| {
                    if connection.dc_id == dc_id {
                        connection.abort_handle.abort();
                        false
                    } else {
                        true
                    }
                });
                ControlFlow::Continue(())
            }
            Request::Quit => ControlFlow::Break(()),
        }
    }

    async fn install_connection(
        &mut self,
        dc_id: i32,
        opened: OpenedConnection,
        mut pending: VecDeque<Rpc>,
    ) {
        let OpenedConnection {
            mut dc_option,
            sender,
            remote_config,
        } = opened;

        if let Err(err) = self.update_config(remote_config).await {
            fail_pending_connect(pending, InvocationError::Session(err));
            return;
        }

        dc_option = match self.session.dc_option(dc_id) {
            Ok(latest) => latest.unwrap_or(dc_option),
            Err(err) => {
                fail_pending_connect(pending, InvocationError::Session(err));
                return;
            }
        };
        let auth_key = sender.auth_key();
        dc_option.auth_key = Some(auth_key);
        if let Err(err) = self.session.set_dc_option(&dc_option).await {
            fail_pending_connect(pending, InvocationError::Session(err));
            return;
        }

        let home_sender = match self.session.home_dc_id() {
            Ok(home_dc) => dc_option.id == home_dc,
            Err(err) => {
                fail_pending_connect(pending, InvocationError::Session(err));
                return;
            }
        };

        // The initConnection exchange above succeeded, so the current salt is
        // server-proven: persist it (keyed by the auth key, which overwrites any
        // salt left by a previous key) and use it as the baseline so the I/O
        // loop only writes again on a server-driven change.
        let salt_store = self.connection_params.salt_store.clone();
        let salt_state = (sender.current_salt(), sender.time_offset());
        if let Some(store) = &salt_store
            && salt_state.0 != 0
        {
            store.store(dc_id, &auth_key, salt_state.0, salt_state.1);
        }

        let (rpc_tx, rpc_rx) = mpsc::unbounded_channel();
        let abort_handle = self.connection_pool.spawn(run_sender(
            sender,
            rpc_rx,
            self.updates_tx.clone(),
            Arc::clone(&self.resync_pending),
            Arc::clone(&self.resync_notify),
            home_sender,
            salt_store,
            dc_id,
            auth_key,
            salt_state,
        ));
        self.connections.push(ConnectionInfo {
            dc_id,
            rpc_tx: rpc_tx.clone(),
            abort_handle,
        });

        while let Some(rpc) = pending.pop_front() {
            if let Err(mpsc::error::SendError(unsent)) = rpc_tx.send(rpc) {
                pending.push_front(unsent);
                if let Some(conn) = self.connections.pop() {
                    conn.abort_handle.abort();
                }
                fail_pending_connect(
                    pending,
                    InvocationError::Dropped("sender stopped during installation"),
                );
                break;
            }
        }
    }

    async fn update_config(
        &self,
        config: tl::types::Config,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        for option in config
            .dc_options
            .iter()
            .map(|tl::enums::DcOption::Option(option)| option)
            .filter(|option| !option.media_only && !option.tcpo_only && option.r#static)
        {
            let existing = self.session.dc_option(option.id)?;
            let prev_addrs = existing.as_ref().map(|d| (d.ipv4, d.ipv6));
            let mut dc_option = existing.unwrap_or_else(|| DcOption {
                id: option.id,
                ipv4: SocketAddrV4::new(Ipv4Addr::from_bits(0), 0),
                ipv6: SocketAddrV6::new(Ipv6Addr::from_bits(0), 0, 0, 0),
                auth_key: None,
            });
            if option.ipv6 {
                dc_option.ipv6 = SocketAddrV6::new(
                    option
                        .ip_address
                        .parse()
                        .expect("Telegram to return a valid IPv6 address"),
                    option.port as _,
                    0,
                    0,
                );
            } else {
                dc_option.ipv4 = SocketAddrV4::new(
                    option
                        .ip_address
                        .parse()
                        .expect("Telegram to return a valid IPv4 address"),
                    option.port as _,
                );
                if dc_option.ipv6.ip().to_bits() == 0 {
                    dc_option.ipv6 = SocketAddrV6::new(
                        dc_option.ipv4.ip().to_ipv6_mapped(),
                        dc_option.ipv4.port(),
                        0,
                        0,
                    )
                }
            }
            if prev_addrs != Some((dc_option.ipv4, dc_option.ipv6)) {
                self.session.set_dc_option(&dc_option).await?;
            }
        }
        Ok(())
    }
}

async fn open_connection(
    dc_option: DcOption,
    api_id: i32,
    params: Arc<ConnectionParams>,
) -> Result<OpenedConnection, InvocationError> {
    let transport = &params.transport;

    let address = if params.use_ipv6 {
        dc_option.ipv6.into()
    } else {
        dc_option.ipv4.into()
    };

    #[cfg(feature = "proxy")]
    let addr = || {
        if let Some(proxy) = params.proxy_url.clone() {
            ServerAddr::Proxied { address, proxy }
        } else {
            ServerAddr::Tcp { address }
        }
    };
    #[cfg(not(feature = "proxy"))]
    let addr = || ServerAddr::Tcp { address };

    let init_connection = tl::functions::InvokeWithLayer {
        layer: tl::LAYER,
        query: tl::functions::InitConnection {
            api_id,
            device_model: params.device_model.clone(),
            system_version: params.system_version.clone(),
            app_version: params.app_version.clone(),
            system_lang_code: params.system_lang_code.clone(),
            lang_pack: "".into(),
            lang_code: params.lang_code.clone(),
            proxy: None,
            params: None,
            query: tl::functions::help::GetConfig {},
        },
    };

    let mut sender = if let Some(auth_key) = dc_option.auth_key {
        let (first_salt, time_offset) = params
            .salt_store
            .as_ref()
            .and_then(|store| store.load(dc_option.id, &auth_key))
            .unwrap_or((0, 0));
        connect_with_auth_and_salt(transport(), addr(), auth_key, first_salt, time_offset)
            .await
            .map_err(InvocationError::Io)?
    } else {
        connect(transport(), addr()).await?
    };

    let enums::Config::Config(remote_config) = match sender.invoke(&init_connection).await {
        Ok(config) => config,
        Err(InvocationError::Transport(transport::Error::BadStatus { status: 404 })) => {
            sender = connect(transport(), addr()).await?;
            sender.invoke(&init_connection).await?
        }
        Err(e) => return Err(e),
    };

    Ok(OpenedConnection {
        dc_option,
        sender,
        remote_config,
    })
}

fn duplicate_invocation_error(err: &InvocationError) -> InvocationError {
    match err {
        InvocationError::Rpc(rpc) => InvocationError::Rpc(rpc.clone()),
        InvocationError::Io(e) => InvocationError::Io(match e.raw_os_error() {
            Some(code) => io::Error::from_raw_os_error(code),
            None => io::Error::new(e.kind(), e.to_string()),
        }),
        InvocationError::Dropped(reason) => InvocationError::Dropped(reason),
        InvocationError::InvalidDc => InvocationError::InvalidDc,
        other => InvocationError::Io(io::Error::other(other.to_string())),
    }
}

fn fail_pending_connect(mut pending: VecDeque<Rpc>, err: InvocationError) {
    let mut original = Some(err);
    while let Some(rpc) = pending.pop_front() {
        if rpc.tx.is_closed() {
            continue;
        }
        let Some(err) = original.take() else {
            unreachable!("original error already delivered");
        };
        let dup = (!pending.is_empty()).then(|| duplicate_invocation_error(&err));
        match rpc.tx.send(Err(err)) {
            Err(Err(undelivered)) => original = Some(undelivered),
            Ok(()) => {
                if let Some(dup) = dup {
                    let mut dup = Some(dup);
                    while let Some(rpc) = pending.pop_front() {
                        if !rpc.tx.is_closed() {
                            let next = if pending.is_empty() {
                                dup.take().unwrap()
                            } else {
                                duplicate_invocation_error(dup.as_ref().unwrap())
                            };
                            let _ = rpc.tx.send(Err(next));
                        }
                    }
                }
                return;
            }
            Err(Ok(_)) => unreachable!(),
        }
    }
}

async fn run_sender(
    mut sender: Sender<Box<dyn transport::Transport + Send>, grammers_mtproto::mtp::Encrypted>,
    mut rpc_rx: mpsc::UnboundedReceiver<Rpc>,
    updates: mpsc::Sender<UpdatesLike>,
    resync_pending: Arc<AtomicBool>,
    resync_notify: Arc<Notify>,
    home_sender: bool,
    salt_store: Option<Arc<dyn SaltStore>>,
    dc_id: i32,
    auth_key: [u8; 256],
    mut salt_state: (i64, i32),
) -> Result<(), ReadError> {
    let mut pending_updates: VecDeque<UpdatesLike> = VecDeque::new();
    let mut updates_closed = false;
    let mut last_activity = Instant::now();
    let idle_sleep = tokio::time::sleep_until(tokio::time::Instant::from_std(
        last_activity + IDLE_NON_HOME_DC_TIMEOUT,
    ));
    tokio::pin!(idle_sleep);

    loop {
        let had_pending = sender.has_pending_requests();
        let idle_deadline =
            tokio::time::Instant::from_std(last_activity + IDLE_NON_HOME_DC_TIMEOUT);
        if idle_sleep.deadline() != idle_deadline {
            idle_sleep.as_mut().reset(idle_deadline);
        }

        tokio::select! {
            step = sender.step() => match step {
                Ok(all_new_updates) => {
                    if !all_new_updates.is_empty() || (had_pending && !sender.has_pending_requests()) {
                        last_activity = Instant::now();
                    }
                    // Persist server-driven salt/offset changes (bad-salt heal,
                    // future-salt refresh, time correction). Comparing against
                    // the last persisted state means a reconnect that reuses a
                    // still-valid salt performs no write at all, and a wrong
                    // one is corrected once then remembered (no avalanche).
                    if let Some(store) = &salt_store {
                        let now = (sender.current_salt(), sender.time_offset());
                        if now != salt_state && now.0 != 0 {
                            store.store(dc_id, &auth_key, now.0, now.1);
                            salt_state = now;
                        }
                    }
                    if updates_closed {
                        continue;
                    }
                    for new_updates in all_new_updates {
                        let update = if pending_updates.is_empty()
                            && !(home_sender && resync_pending.load(Ordering::Acquire))
                        {
                            match updates.try_send(new_updates) {
                                Ok(()) => continue,
                                Err(mpsc::error::TrySendError::Full(u)) => u,
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    debug!("updates channel closed, stopping update forwarding");
                                    updates_closed = true;
                                    pending_updates.clear();
                                    break;
                                }
                            }
                        } else {
                            new_updates
                        };
                        if pending_updates.len() >= MAX_PENDING_UPDATES {
                            warn!(
                                dc_id,
                                capacity = updates.max_capacity(),
                                buffered = pending_updates.len(),
                                "pending updates buffer full; requesting resync",
                            );
                            pending_updates.clear();
                            if home_sender {
                                match updates.try_send(UpdatesLike::ConnectionClosed) {
                                    Ok(()) => {}
                                    Err(mpsc::error::TrySendError::Full(_)) => {
                                        request_resync(&resync_pending, &resync_notify);
                                    }
                                    Err(mpsc::error::TrySendError::Closed(_)) => {
                                        updates_closed = true;
                                    }
                                }
                            }
                            break;
                        }
                        pending_updates.push_back(update);
                    }
                },
                Err(err) => {
                    if home_sender && !updates_closed {
                        match updates.try_send(UpdatesLike::ConnectionClosed) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                request_resync(&resync_pending, &resync_notify);
                            }
                            Err(mpsc::error::TrySendError::Closed(_)) => {}
                        }
                    }
                    break Err(err)
                },
            },
            permit = updates.reserve(), if !updates_closed && !pending_updates.is_empty() && !(home_sender && resync_pending.load(Ordering::Acquire)) => {
                match permit {
                    Ok(permit) => {
                        if let Some(update) = pending_updates.pop_front() {
                            permit.send(update);
                        }
                    }
                    Err(_) => {
                        debug!("updates channel closed, stopping update forwarding");
                        updates_closed = true;
                        pending_updates.clear();
                    }
                }
            },
            rpc = rpc_rx.recv() => match rpc {
                Some(rpc) => {
                    last_activity = Instant::now();
                    sender.enqueue_body(rpc.body, rpc.tx);
                }
                None => break Ok(()),
            },
            _ = &mut idle_sleep, if !home_sender && !sender.has_pending_requests() => {
                debug!(dc_id, "closing idle non-home DC sender");
                break Ok(());
            }
        }
    }
}

impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invoke { dc_id, body, tx } => f
                .debug_struct("Invoke")
                .field("dc_id", dc_id)
                .field(
                    "request",
                    &body
                        .get(..4)
                        .and_then(|bytes| bytes.try_into().ok())
                        .map(|constructor_id| tl::name_for_id(u32::from_le_bytes(constructor_id)))
                        .unwrap_or("?"),
                )
                .field("tx", tx)
                .finish(),
            Self::CheckRetry {
                error,
                fail_count,
                slept_so_far,
                tx,
            } => f
                .debug_struct("CheckRetry")
                .field("error", error)
                .field("fail_count", fail_count)
                .field("slept_so_far", slept_so_far)
                .field("tx", tx)
                .finish(),
            Self::Disconnect { dc_id } => {
                f.debug_struct("Disconnect").field("dc_id", dc_id).finish()
            }
            Self::Quit => write!(f, "Quit"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sticky_resync_delivers_connection_closed_after_full_updates_channel_drains() {
        let (updates_tx, mut updates_rx) = mpsc::channel::<UpdatesLike>(2);
        updates_tx.send(UpdatesLike::ConnectionClosed).await.unwrap();
        updates_tx
            .send(UpdatesLike::Updates(enums::Updates::TooLong))
            .await
            .unwrap();

        let resync_pending = Arc::new(AtomicBool::new(false));
        let resync_notify = Arc::new(Notify::new());

        // Channel is full: disconnect falls back to the pool-owned sticky signal without blocking.
        assert!(updates_tx.try_send(UpdatesLike::ConnectionClosed).is_err());
        request_resync(&resync_pending, &resync_notify);
        request_resync(&resync_pending, &resync_notify);

        let tx_bg = updates_tx.clone();
        let pending_bg = Arc::clone(&resync_pending);
        let notify_bg = Arc::clone(&resync_notify);
        let deliver = tokio::spawn(async move {
            while !pending_bg.load(Ordering::Acquire) {
                notify_bg.notified().await;
            }
            if let Ok(permit) = tx_bg.reserve().await {
                if pending_bg.swap(false, Ordering::AcqRel) {
                    permit.send(UpdatesLike::ConnectionClosed);
                }
            }
        });

        // Drain the two already-queued items; the third must be the coalesced ConnectionClosed.
        assert!(matches!(updates_rx.recv().await, Some(UpdatesLike::ConnectionClosed)));
        assert!(matches!(
            updates_rx.recv().await,
            Some(UpdatesLike::Updates(enums::Updates::TooLong))
        ));
        let resync = tokio::time::timeout(Duration::from_secs(1), updates_rx.recv())
            .await
            .expect("resync signal should be delivered once space opens");
        assert!(matches!(resync, Some(UpdatesLike::ConnectionClosed)));
        deliver.await.unwrap();
        assert!(!resync_pending.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn sticky_resync_does_not_hang_when_receiver_is_dropped() {
        let (updates_tx, updates_rx) = mpsc::channel::<UpdatesLike>(1);
        drop(updates_rx);
        let resync_pending = Arc::new(AtomicBool::new(false));
        let resync_notify = Arc::new(Notify::new());
        request_resync(&resync_pending, &resync_notify);
        assert!(updates_tx.reserve().await.is_err());
    }
}

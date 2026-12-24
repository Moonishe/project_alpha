mod actions;
mod admin_tools;
mod chat_activity;
mod chats;
mod cleaner;
mod commands;
mod config;
mod currency;
mod download;
mod forum;
mod folder_membership;
mod instant_view;
mod inline_bots;
mod error;
pub mod local_channels;
pub mod lookup;
mod markup;
mod media;
mod link_preview;
mod ai_tools;
mod media_cache;
mod media_copy;
mod media_picker;
pub mod media_stream;
mod mem;
mod moderation;
pub mod net;
pub mod net_log;
pub mod regex_filter;
mod rich_message;
mod saved_sources;
mod scheduled_queue;
mod signed_gifts;
mod outbox;
pub mod plugins;
mod profile_media;
mod profile_migration;
mod public_activity;
pub mod round_inspect;
pub mod round_window;
pub mod notify_window;
pub mod scam_registry;
pub mod security;
mod service;
mod search_pagination;
mod settings;
mod stickers;
pub mod stories;
mod store;
mod tg;
mod transcribe;
pub mod translate;
mod tray;
mod tray_badge;
pub mod updater;
mod updates;
pub mod vault;
mod welcome;
mod voice;
mod webview;
mod warmup;
#[cfg(windows)]
mod window_geometry;
pub mod windows_notify;
#[cfg(windows)]
mod windows_shell;

use tauri::{Emitter, Manager};

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

static VPN_WATCH_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static VPN_WATCH_NOTIFY: std::sync::LazyLock<tokio::sync::Notify> =
    std::sync::LazyLock::new(tokio::sync::Notify::new);

/// Secret migration is a startup invariant: continuing would leave legacy
/// credentials in settings.json and make a failed migration look successful.
fn migrate_legacy_secrets_or_fail(
    settings: &settings::Settings,
    vault: &vault::SecretVault,
) -> Result<(), Box<dyn std::error::Error>> {
    match settings.migrate_secrets_to_vault(vault) {
        Ok(_) => Ok(()),
        Err(err) => {
            tracing::error!(code = %err.code, "required secret migration failed; startup is blocked");
            Err(std::io::Error::other(
                "secure credential migration failed; resolve storage access and restart",
            )
            .into())
        }
    }
}

pub(crate) fn notify_vpn_watch(enabled: bool) {
    VPN_WATCH_ENABLED.store(enabled, std::sync::atomic::Ordering::Release);
    VPN_WATCH_NOTIFY.notify_one();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Ensure rustls always has an explicit CryptoProvider installed globally
    // before any WebSocket/TLS client (e.g. TG WS-Proxy) runs.
    let _ = rustls::crypto::ring::default_provider().install_default();
    // Keep a bounded worker count without constraining workers to an unusually
    // small stack; deeper request-processing paths need more headroom in debug
    // builds. The blocking pool still handles transcode/eviction off workers.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .max_blocking_threads(12)
        .thread_stack_size(2 * 1024 * 1024)
        .enable_all()
        .build()
        .expect("tokio runtime");
    tauri::async_runtime::set(runtime.handle().clone());
    // The runtime must outlive every task; keep it for the process lifetime.
    std::mem::forget(runtime);
    tauri::Builder::default()
        // A second copy would share the database and the session with the
        // first; starting project_alpha again just brings the running one forward.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A duplicate autostart launch must not unexpectedly open the
            // already running tray instance. An ordinary second launch or Jump List action does.
            if let Some(action) = tray::parse_action_from_args(args.iter()) {
                let bring_front = !matches!(
                    action,
                    tray::ShellAction::ToggleGhost | tray::ShellAction::ToggleStreamer
                );
                tray::dispatch_shell_action(app, action, bring_front);
            } else if windows_notify::is_toast_activation_launch(args.iter()) {
                // Windows COM SCM delivers the activation callback directly to the running
                // instance's LocalServer32 activator; do not blindly force the window open.
            } else if !args.iter().any(|arg| arg == tray::MINIMIZED_ARG) {
                tray::show_main(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        // Started with Windows, the app opens straight to the tray with no
        // window (and no WebView): about 5 MB until the user opens it.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![tray::MINIMIZED_ARG]),
        ))
        .register_asynchronous_uri_scheme_protocol(media_stream::SCHEME, |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                responder.respond(media_stream::handle_request(app, req).await);
            });
        })
        .setup(|app| {
            // Structured logging: stderr for the dev console (debug builds
            // only — a release run has no console to print to) plus a
            // daily-rotated file in the OS log directory, so tray-only
            // installs leave a trace too. RUST_LOG overrides the level.
            let log_dir = app.path().app_log_dir()?;
            use tracing_appender::rolling::{RollingFileAppender, Rotation};
            let appender = std::fs::create_dir_all(&log_dir).ok().and_then(|()| {
                RollingFileAppender::builder()
                    .rotation(Rotation::DAILY)
                    .filename_prefix("project_alpha.log")
                    .max_log_files(14)
                    .build(&log_dir)
                    .ok()
            });
            let (file_writer, guard) = appender
                .map(|appender| {
                    tracing_appender::non_blocking::NonBlockingBuilder::default()
                        .buffered_lines_limit(512)
                        .finish(appender)
                })
                .unzip();
            use tracing_subscriber::layer::SubscriberExt;
            use tracing_subscriber::util::SubscriberInitExt;
            let filter = tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
            let stderr_layer = cfg!(debug_assertions)
                .then(|| tracing_subscriber::fmt::layer().with_writer(std::io::stderr));
            tracing_subscriber::registry()
                .with(filter)
                .with(stderr_layer)
                .with(file_writer.map(|writer| {
                    tracing_subscriber::fmt::layer()
                        .with_ansi(false)
                        .with_writer(writer)
                }))
                .init();
            app.manage(std::sync::Mutex::new(guard));
            let panic_log_path = log_dir.join("panic.log");
            let prev_hook = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                let msg = info
                    .payload()
                    .downcast_ref::<&str>()
                    .copied()
                    .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                    .unwrap_or("<non-string panic payload>");
                let location = info
                    .location()
                    .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                    .unwrap_or_else(|| "<unknown location>".to_owned());
                let thread = std::thread::current()
                    .name()
                    .unwrap_or("<unnamed>")
                    .to_owned();
                tracing::error!(thread = %thread, location = %location, panic = %msg, "fatal panic");
                if let Ok(mut file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&panic_log_path)
                {
                    use std::io::Write;
                    let ts = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let _ = writeln!(file, "[{ts}] thread={thread} location={location} panic={msg}");
                    let _ = file.flush();
                }
                prev_hook(info);
            }));
            let paths = app.path();
            let config_dir = paths.app_config_dir()?;
            let data_dir = paths.app_data_dir()?;
            let cache_dir = paths.app_cache_dir()?;
            // A pre-multi-account install moves into its account slot before
            // the manager reads the directories; a failed move must not keep
            // the app from starting (the login can always be redone).
            let cache_media_root = cache_dir.join("media");
            if let Err(err) =
                profile_migration::migrate_legacy_profile(&config_dir, &data_dir, &cache_dir)
            {
                tracing::warn!("legacy profile migration skipped: {}", err.message);
            }
            let _ = tg::migrate_legacy_layout(&data_dir, &cache_media_root);
            let accounts = tg::Accounts::new(
                config_dir.clone(),
                data_dir,
                cache_media_root.clone(),
            );
            accounts.set_app(app.handle().clone());
            app.manage(accounts);
            net::proxy_health::spawn(app.handle().clone());
            app.manage(outbox::Queue::default());
            tg::spawn_logged("outgoing-queue", outbox::work(app.handle().clone()));
            app.manage(signed_gifts::GiftCheckouts::default());
            app.manage(profile_media::ProfileMedia::default());
            let scam_registry = scam_registry::ScamRegistry::new(config_dir.clone());
            app.manage(scam_registry);
            let plugin_store = plugins::PluginStore::new(config_dir.join("plugins"));
            app.manage(plugin_store);
            app.manage(currency::CurrencyCache::new(config_dir.join("currency-rates.json")));
            let secret_vault = vault::SecretVault::new(config_dir.clone());
            migrate_legacy_secrets_or_fail(
                &app.state::<tg::Telegram>().settings,
                &secret_vault,
            )?;
            app.manage(secret_vault);
            app.manage(vault::AppPasscodeStore::new(config_dir.clone()));
            #[cfg(windows)]
            windows_shell::init_recording_mute_recovery(&config_dir);
            let round_window_state = round_window::RoundWindowState::new(config_dir);
            app.manage(round_window_state);
            // Connect the active account right away, not when the window first
            // asks: started into the tray there is no window, yet its new
            // messages should still ring. E1: the other accounts stay lazy (no
            // live connection); their unread is swept from SQLite below.
            let handle = app.handle().clone();
            tg::spawn_logged("connect-all", async move {
                handle.state::<tg::Telegram>().connect_all().await;
            });
            let initial_vpn_bypass = app
                .state::<tg::Telegram>()
                .settings
                .snapshot()
                .bypass_proxy_on_vpn;
            VPN_WATCH_ENABLED.store(initial_vpn_bypass, std::sync::atomic::Ordering::Release);
            let vpn_watch_handle = app.handle().clone();
            tg::spawn_logged("vpn-route-watcher", async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                interval.tick().await;
                loop {
                    if !VPN_WATCH_ENABLED.load(std::sync::atomic::Ordering::Acquire) {
                        VPN_WATCH_NOTIFY.notified().await;
                        interval.reset();
                        continue;
                    }
                    tokio::select! {
                        _ = interval.tick() => {
                            let tg = vpn_watch_handle.state::<tg::Telegram>();
                            if tg.settings.snapshot().bypass_proxy_on_vpn {
                                let _ = tg.sync_route_if_drifted().await;
                            } else {
                                VPN_WATCH_ENABLED.store(false, std::sync::atomic::Ordering::Release);
                            }
                        }
                        _ = VPN_WATCH_NOTIFY.notified() => {
                            interval.reset();
                        }
                    }
                }
            });
            // Reclaim upload staging temp files abandoned by a previous session.
            actions::schedule_staging_prune();
            // Reclaim interrupted picture/avatar/emoji downloads (C-1): only
            // `.part` files past the stale age are removed, so a download
            // starting now is never raced.
            tauri::async_runtime::spawn_blocking(move || media::sweep_stale_partials(&cache_media_root));
            // WAL hygiene: checkpoint every account's cache every 5 minutes
            // so the -wal sidecars stay bounded on long-running sessions, then
            // trim the LIVE connections' page caches (shrink_memory is
            // per-connection; the checkpoint pass only shrinks its own).
            let handle = app.handle().clone();
            tg::spawn_logged("wal-checkpoint", async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(300));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                // Consume the immediate first tick: the first pass runs after
                // 5 minutes, not at startup.
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let checkpoint_handle = handle.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        use tauri::Manager;
                        if let Some(tg) = checkpoint_handle.try_state::<tg::Telegram>() {
                            tg.checkpoint_caches();
                        }
                    })
                    .await;
                    // RAM wave 1: the checkpoint above ran on short-lived
                    // maintenance connections; release the live accounts'
                    // page-cache pages too (idle/tray RAM). Async: the manager
                    // lock is a tokio mutex, cloned out before any Db lock.
                    if let Some(tg) = handle.try_state::<tg::Telegram>() {
                        tg.shrink_live_caches().await;
                    }
                }
            });
            // E1: lazy (inactive) accounts hold no live connection, so their
            // unread reaches the tray only through a read-only sweep of their
            // SQLite. Recompute every 60s as a safety net under the event-driven
            // sweeps — no network, and the blocking pool keeps the worker free.
            let handle = app.handle().clone();
            tg::spawn_logged("lazy-unread-sweep", async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                // Consume the immediate first tick: the first pass runs after
                // 60 seconds, not racing cold startup (`connect_all` / `prune_staging`).
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let handle = handle.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        use tauri::Manager;
                        if let Some(tg) = handle.try_state::<tg::Telegram>() {
                            tg.recompute_unread();
                        }
                    })
                    .await;
                }
            });
            let sub_handle = app.handle().clone();
            tg::spawn_logged("subscription-auto-refresh", async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(1800));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                interval.tick().await;
                loop {
                    interval.tick().await;
                    use tauri::Manager;
                    if let Some(tg) = sub_handle.try_state::<tg::Telegram>() {
                        if tg.settings.network_allowed() {
                            let _ = tg.refresh_due_subscriptions(false).await;
                        }
                    }
                }
            });
            mem::show_in_title(app.handle().clone());
            // Initialize native Windows 10/11 WinRT Toast engine & portable AUMID
            // identity BEFORE tray/windows so notifications work reliably even when
            // closed to the tray or started minimized.
            windows_notify::init(app.handle());
            // Sync persisted streamer_mode into tray BEFORE tray::init so cold starts
            // (including `--minimized`) never flash real unread counts or sender info.
            tray::set_streamer_mode(
                app.handle(),
                app.state::<tg::Telegram>().settings.snapshot().streamer_mode,
            );
            // A missing tray is not fatal: the app then quits when closed.
            if let Err(error) = tray::init(app.handle()) {
                tracing::error!(%error, "tray initialization failed");
            }
            #[cfg(windows)]
            if let Ok(exe) = std::env::current_exe() {
                let app_id = app.config().identifier.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = crate::windows_shell::install_jump_list(&app_id, &exe, 32512) {
                        tracing::debug!(%error, "could not register Windows Taskbar Jump List");
                    }
                });
            }
            // The main window has `create: false` in `tauri.conf.json` so
            // starting into the tray never spawns WebView2 at all.
            let startup_action = tray::parse_action_from_args(std::env::args());
            let minimized = std::env::args_os()
                .any(|arg| arg == std::ffi::OsStr::new(tray::MINIMIZED_ARG));
            let toast_launch = windows_notify::is_toast_activation_launch(std::env::args_os());
            if let Some(action) = startup_action {
                tray::dispatch_shell_action(app.handle(), action, true);
            } else if (!minimized && !toast_launch) || !tray::available() {
                tray::show_main(app.handle());
            }
            // Register Tauri v2 Updater only when a non-empty signing public key is
            // configured so local/bootstrap builds start cleanly without panicking.
            let updater_service = if updater::configured_pubkey(app.config()).is_some() {
                match app
                    .handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())
                {
                    Ok(()) => updater::UpdaterService::new(true, None),
                    Err(err) => {
                        tracing::warn!("updater plugin init skipped: {err}");
                        updater::UpdaterService::new(
                            false,
                            Some(format!("Не удалось инициализировать модуль обновлений: {err}")),
                        )
                    }
                }
            } else {
                updater::UpdaterService::new(
                    false,
                    Some("Ключ подписи обновлений ещё не задан для этой сборки.".to_string()),
                )
            };
            app.manage(updater_service);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Resized(_) => {
                if window.label() == "main" {
                    webview::on_resized(window);
                    net::proxy_health::wake(window.app_handle());
                    // Restore from minimize fires Resized: wake the title task
                    // so it leaves its tray pause promptly (it re-checks visibility).
                    mem::wake();
                }
            }
            tauri::WindowEvent::Focused(focused) => {
                if window.label() == "main" {
                    webview::on_focused(window, *focused);
                    net::proxy_health::wake(window.app_handle());
                } else if window.label() == notify_window::NOTIFY_WINDOW_LABEL && !*focused {
                    notify_window::on_window_blur(window);
                }
            }
            tauri::WindowEvent::Moved(pos) => {
                if window.label() == round_window::ROUND_WINDOW_LABEL {
                    if let Some(state) =
                        window.app_handle().try_state::<round_window::RoundWindowState>()
                    {
                        let monitor = window.current_monitor().ok().flatten();
                        let scale = state.geometry().scale;
                        let (clamped_x, clamped_y) = round_window::clamp_physical_position(
                            window.app_handle(),
                            monitor,
                            pos.x,
                            pos.y,
                            scale,
                        );
                        state.update_position_in_memory(clamped_x, clamped_y);
                        if clamped_x != pos.x || clamped_y != pos.y {
                            let _ = window.set_position(tauri::PhysicalPosition::new(clamped_x, clamped_y));
                        }
                    }
                }
            }
            tauri::WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                #[cfg(windows)]
                {
                    windows_shell::set_recording_system_mute(false);
                    if let Ok(hwnd) = window.hwnd() {
                        window_geometry::remember(window, hwnd);
                        windows_shell::clear(hwnd);
                    }
                }
                if let Some(state) =
                    window.app_handle().try_state::<round_window::RoundWindowState>()
                {
                    state.bump_lifecycle_epoch();
                }
                let _ = round_window::close_and_clear_session(window.app_handle());
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == "main" {
                    net::proxy_health::wake(window.app_handle());
                    let _ = round_window::close(window.app_handle());
                    if let Some(tg) = window.try_state::<tg::Telegram>() {
                        tg.set_active_chat(None);
                    }
                    webview::on_destroyed(window);
                    // Window gone: let the title task re-evaluate and park at once.
                    mem::wake();
                } else if window.label() == round_window::ROUND_WINDOW_LABEL {
                    let closed_session_id = window
                        .app_handle()
                        .try_state::<round_window::RoundWindowState>()
                        .and_then(|state| {
                            let sid = state.latest_session().and_then(|s| s.session_id);
                            state.on_window_destroyed();
                            state.set_latest_session(None);
                            state.persist_geometry_async();
                            sid
                        });
                    let _ = window.app_handle().emit("round:closed", closed_session_id);
                } else if window.label() == notify_window::NOTIFY_WINDOW_LABEL {
                    notify_window::on_window_destroyed();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::save_keys,
            commands::clear_keys,
            commands::request_code,
            commands::submit_code,
            commands::submit_password,
            commands::back_to_phone,
            commands::login_qr,
            commands::qr_refresh,
            commands::check_qr,
            commands::sign_out,
            commands::accounts_list,
            commands::accounts_switch,
            commands::accounts_add,
            commands::accounts_adding,
            commands::accounts_cancel_add,
            commands::accounts_logout,
            commands::cached_dialogs,
            commands::search_cached_dialogs,
            commands::load_dialogs,
            commands::cached_history,
            commands::warm_chat_preview,
            commands::preload_message_thumb,
            commands::cancel_thumb_preload,
            commands::chat_activity,
            commands::quote_previews,
            commands::history,
            commands::prefetch_history,
            commands::messages_around,
            commands::send_message,
            link_preview::link_preview,
            ai_tools::summarize_message,
            ai_tools::compose_text_with_ai,
            outbox::submit_outgoing,
            outbox::outgoing_staging_generation,
            outbox::outgoing_queue,
            outbox::change_outgoing,
            commands::send_rich_message,
            commands::load_rich_message,
            commands::mark_read,
            commands::message_image,
            commands::avatar,
            commands::custom_emoji,
            commands::message_file,
            commands::cancel_download,
            commands::deleted_media_path,
            commands::save_file,
            commands::cancel_save_file,
            commands::read_local_pdf_bytes,
            commands::open_downloaded_file,
            commands::window_motion_state,
            commands::saved_sources_page,
            commands::chat_permissions,
            commands::chat_admins,
            commands::chat_admin_log,
            commands::list_scheduled_messages,
            commands::send_scheduled_now,
            commands::delete_scheduled_messages,
            commands::reschedule_message,
            commands::save_rich_document,
            signed_gifts::quote_signed_gift,
            signed_gifts::confirm_signed_gift,
            commands::peer_info,
            commands::peer_media_counts,
            public_activity::public_activity,
            profile_media::photos::profile_photos,
            profile_media::photos::profile_photo,
            profile_media::profile_music,
            profile_media::profile_gifts,
            profile_media::profile_gift_collections,
            profile_media::groups::profile_common_groups,
            profile_media::profile_artwork,
            profile_media::stream::profile_music_url,
            commands::peer_presence,
            commands::shared_media,
            commands::pinned_summary,
            commands::set_muted,
            commands::contacts,
            commands::set_active_chat,
            commands::set_unread,
            commands::sync_notification_sound,
            commands::get_system_theme,
            commands::get_system_locale,
            commands::set_desktop_appearance,
            commands::render_tray_preview,
            commands::send_file,
            commands::send_voice,
            commands::upload_file,
            commands::stage_file,
            commands::discard_staged_file,
            commands::staging_generation,
            commands::send_album,
            commands::set_typing,
            commands::folders,
            commands::save_folder,
            commands::prepare_folder_membership,
            commands::apply_folder_membership,
            commands::undo_folder_membership,
            commands::delete_folder,
            commands::reorder_folders,
            commands::cache_size,
            commands::cache_breakdown,
            commands::clear_cache_categories,
            commands::clear_cache,
            commands::evict_message_media_cache,
            commands::search_chat,
            commands::search_global,
            commands::release_search_cursor,
            commands::search_people,
            commands::resolve_username,
            commands::query_inline_bot,
            commands::cancel_inline_bot_query,
            commands::send_inline_bot_result,
            commands::inline_bot_result_media,
            commands::start_inline_bot,
            commands::pin_dialog,
            commands::mark_unread,
            commands::archive_dialog,
            commands::dialog_archive_state,
            commands::clear_history,
            commands::delete_chat,
            commands::react,
            commands::allowed_reactions,
            commands::message_reactions_list,
            commands::message_read_at,
            commands::message_read_participants,
            commands::get_discussion_message,
            commands::get_replies,
            forum::forum_topics,
            forum::forum_topic_history,
            forum::forum_topic_mark_read,
            forum::forum_search,
            forum::forum_topic_pins,
            commands::edit_message,
            commands::edit_message_media,
            commands::delete_messages,
            commands::pin_message,
            commands::forward_messages,
            commands::subscribe,
            commands::get_settings,
            commands::set_setting,
            commands::set_download_boost,
            commands::set_capture_protection,
            commands::set_proxy,
            commands::ghost_exception,
            commands::ghost_exceptions,
            commands::ghost_typing_exception,
            commands::ghost_typing_exceptions,
            commands::chat_receipts,
            commands::contact_last_seen,
            commands::message_revisions,
            commands::cached_message,
            commands::burn_ephemeral,
            commands::send_vote,
            commands::bot_callback_answer,
            commands::send_poll,
            commands::channel_feed,
            commands::set_device_fingerprint,
            commands::upcoming_birthdays,
            commands::transcribe_media,
            commands::cleaner_count_own,
            commands::cleaner_purge_own,
            commands::cleaner_cancel,
            commands::inspect_round_video,
            commands::list_local_channels,
            commands::add_local_channel,
            commands::remove_local_channel,
            commands::mark_local_channel_read,
            commands::refresh_local_channels,
            commands::channel_status,
            commands::join_channel,
            commands::user_approx_activity,
            commands::current_session_device,
            commands::group_members,
            moderation::moderation_blocked_peers,
            moderation::moderation_blocked_details,
            moderation::moderation_set_peer_blocked,
            moderation::moderation_restrictions,
            currency::currency_rates,
            lookup::lookup_wiki_summary,
            lookup::lookup_github_info,
            commands::supported_voice_mime_types,
            stickers::sticker_sets_list,
            stickers::sticker_set_items,
            stickers::saved_gifs_list,
            stickers::picker_media_thumb,
            stickers::picker_media_animation,
            stickers::picker_media_thumbs_cached,
            stickers::send_saved_document,
            welcome::welcome_templates,
            welcome::welcome_template_save,
            welcome::welcome_template_delete,
            commands::message_details_export,
            commands::message_technical_details,
            commands::list_local_message_pins,
            commands::set_local_message_pin,
            commands::clear_local_message_pins,
            commands::read_text_preview,
            commands::show_local_notification,
            commands::sync_custom_notifications,
            commands::notify_popup_bootstrap,
            commands::notify_popup_resize,
            commands::notify_popup_focus_reply,
            commands::notify_popup_action,
            commands::notify_popup_preview,
            commands::cross_account_forward,
            commands::save_ttl_to_downloads,
            commands::send_video_as_round,
            commands::open_checked_external_url,
            commands::scam_registry_import,
            commands::scam_registry_lookup,
            commands::scam_registry_status,
            commands::scam_registry_clear,
            commands::round_window_open,
            commands::round_window_update,
            commands::round_window_close,
            commands::round_window_command,
            commands::round_window_session,
            commands::list_local_media_folders,
            commands::list_local_media,
            commands::read_local_media_bytes,
            commands::local_media_thumb,
            commands::plugins_list,
            commands::plugins_install,
            commands::plugins_toggle,
            commands::plugins_set_pinned,
            commands::plugins_set_grants,
            commands::plugins_set_setting,
            commands::plugins_reset_settings,
            commands::plugins_remove,
            commands::plugins_set_safe_mode,
            commands::plugins_record_strike,
            commands::plugins_export_backup,
            commands::plugins_import_backup,
            commands::net_status,
            commands::fetch_tracking_filter,
            commands::fetch_extera_profiles,
            commands::net_save_proxy,
            commands::net_delete_proxy,
            commands::net_import_proxies,
            commands::net_select_proxy,
            commands::net_set_proxy_enabled,
            commands::net_check_proxy,
            commands::net_proxy_health,
            commands::net_check_active_proxy,
            commands::net_check_all_proxies,
            commands::net_check_tg_ws_proxy,
            commands::net_rotate_proxy,
            commands::net_set_tg_ws_proxy,
            commands::net_set_advanced,
            commands::net_logs_list,
            commands::net_logs_clear,
            commands::net_save_subscription,
            commands::net_delete_subscription,
            commands::net_refresh_subscription,
            commands::net_refresh_all_subscriptions,
            commands::net_set_media_route,
            commands::set_account_privacy,
            commands::patch_global_privacy,
            commands::patch_account_privacy,
            commands::toggle_account_ghost,
            commands::clear_account_privacy,
            commands::toggle_spoiler_chat,
            commands::security_status,
            commands::security_set_pin,
            commands::security_clear_pin,
            commands::security_set_panic_pin,
            commands::security_verify_pin,
            commands::security_lock_hidden,
            commands::security_set_hidden_config,
            commands::translate_message,
            commands::translate_poll,
            commands::translate_text,
            commands::set_translation_settings,
            commands::toggle_chat_auto_translate,
            commands::clear_translations_cache,
            commands::set_voice_bitrate,
            commands::ban_member,
            commands::restrict_member,
            commands::kick_member,
            commands::delete_user_messages,
            commands::set_recording_audio_mute,
            commands::secret_get,
            commands::secret_set,
            commands::secret_delete,
            commands::secret_wipe_slot,
            commands::app_passcode_status,
            commands::app_passcode_set,
            commands::app_passcode_migrate,
            commands::app_passcode_set_autolock,
            commands::app_passcode_clear_panic,
            commands::app_passcode_clear,
            commands::app_passcode_lock,
            commands::app_passcode_verify,
            commands::mark_voice_read,
            commands::save_cloud_draft,
            commands::get_cloud_drafts,
            commands::media_stream_url,
            commands::repeat_as_copy,
            commands::filter_preset_packs,
            commands::filter_match_batch,
            commands::transcribe_audio_bytes,
            commands::get_system_accent,
            commands::load_instant_view,
            commands::stories_list,
            commands::stories_for_peer,
            commands::story_media,
            commands::stories_mark_read,
            commands::render_username_qr,
            commands::channel_recommendations,
            updater::updater_status,
            updater::updater_set_channel,
            updater::updater_check,
            updater::updater_download,
            updater::updater_cancel_download,
            updater::install_and_relaunch,
            tray::sync_tray_menu,
            tray::take_pending_shell_action,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            if matches!(&event, tauri::RunEvent::Exit) {
                windows_notify::shutdown();
                #[cfg(windows)]
                windows_shell::set_recording_system_mute(false);
                if let Some(guard) = _app.try_state::<
                    std::sync::Mutex<Option<tracing_appender::non_blocking::WorkerGuard>>,
                >() {
                    drop(guard.lock().unwrap_or_else(|e| e.into_inner()).take());
                }
            }
            if matches!(&event, tauri::RunEvent::ExitRequested { code: Some(_), .. }) {
                round_window::close_sync(_app);
                #[cfg(windows)]
                if let Some(window) = _app.get_webview_window("main") {
                    if let Ok(hwnd) = window.hwnd() {
                        windows_shell::clear(hwnd);
                    }
                }
            }
            // Closing the last window asks to exit with no code: keep running
            // in the tray instead. `app.exit(..)` carries a code and goes through.
            // Without a tray icon (some Linux desktops) there would be no way
            // back, so the app simply quits.
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
                if tray::available() && !updater::is_installing() {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(test)]
mod secret_migration_startup_tests {
    use super::migrate_legacy_secrets_or_fail;

    #[test]
    fn failed_vault_migration_blocks_startup_without_scrubbing_source() {
        let root = std::env::temp_dir().join(format!(
            "project_alpha-secret-startup-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let legacy = "legacy-secret-kept-for-retry";
        let settings_path = root.join("settings.json");
        std::fs::write(
            &settings_path,
            serde_json::to_vec(&serde_json::json!({
                "translationDeeplKey": legacy,
            }))
            .unwrap(),
        )
        .unwrap();
        // A corrupt vault makes the migration fail before it can safely scrub
        // settings.json. Startup must not continue in this state.
        std::fs::write(root.join("secrets.vault.json"), b"not-json").unwrap();

        let settings = crate::settings::Settings::new(root.clone());
        let vault = crate::vault::SecretVault::new(root.clone());
        assert!(migrate_legacy_secrets_or_fail(&settings, &vault).is_err());
        assert!(std::fs::read_to_string(&settings_path)
            .unwrap()
            .contains(legacy));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn no_legacy_secrets_allow_startup_without_creating_a_vault() {
        let root = std::env::temp_dir().join(format!(
            "project_alpha-secret-startup-empty-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let settings = crate::settings::Settings::new(root.clone());
        let vault = crate::vault::SecretVault::new(root.clone());
        assert!(migrate_legacy_secrets_or_fail(&settings, &vault).is_ok());
        assert!(!root.join("secrets.vault.json").exists());

        std::fs::remove_dir_all(root).unwrap();
    }
}

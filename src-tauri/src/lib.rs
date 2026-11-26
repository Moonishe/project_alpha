mod actions;
mod chats;
mod cleaner;
mod commands;
mod config;
mod download;
mod error;
pub mod local_channels;
mod markup;
mod media;
mod media_copy;
mod media_picker;
mod mem;
pub mod round_inspect;
pub mod round_window;
pub mod scam_registry;
mod service;
mod settings;
mod store;
mod tg;
mod transcribe;
mod tray;
#[cfg(any(windows, test))]
mod tray_badge;
mod updates;
mod voice;
mod webview;
#[cfg(windows)]
mod windows_shell;

use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Small runtime: a few workers with 512 KB stacks instead of the default
    // one 2 MB-stack worker per core (which reserves tens of MB of stacks).
    // The blocking pool still handles transcode/eviction off the workers.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .thread_stack_size(512 * 1024)
        .enable_all()
        .build()
        .expect("tokio runtime");
    tauri::async_runtime::set(runtime.handle().clone());
    // The runtime must outlive every task; keep it for the process lifetime.
    std::mem::forget(runtime);
    tauri::Builder::default()
        // A second copy would share the database and the session with the
        // first; starting kyus again just brings the running one forward.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A duplicate autostart launch must not unexpectedly open the
            // already running tray instance. An ordinary second launch does.
            if !args.iter().any(|arg| arg == tray::MINIMIZED_ARG) {
                tray::show_main(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        // Started with Windows, the app opens straight to the tray with no
        // window (and no WebView): about 5 MB until the user opens it.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![tray::MINIMIZED_ARG]),
        ))
        .setup(|app| {
            // Structured logging: stderr for the dev console (debug builds
            // only — a release run has no console to print to) plus a
            // daily-rotated file in the OS log directory, so tray-only
            // installs leave a trace too. RUST_LOG overrides the level.
            let log_dir = app.path().app_log_dir()?;
            std::fs::create_dir_all(&log_dir)?;
            let (file_writer, guard) = tracing_appender::non_blocking::NonBlockingBuilder::default()
                .buffered_lines_limit(8192)
                .finish(tracing_appender::rolling::daily(&log_dir, "kyus.log"));
            use tracing_subscriber::layer::SubscriberExt;
            use tracing_subscriber::util::SubscriberInitExt;
            let filter = tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
            let stderr_layer = cfg!(debug_assertions)
                .then(|| tracing_subscriber::fmt::layer().with_writer(std::io::stderr));
            tracing_subscriber::registry()
                .with(filter)
                .with(stderr_layer)
                .with(
                    tracing_subscriber::fmt::layer()
                        .with_ansi(false)
                        .with_writer(file_writer),
                )
                .init();
            // WHY: the non-blocking writer only flushes when its guard
            // drops, and the app logs for its whole life — so the guard
            // must never drop. Forgetting it leaks one small struct on
            // purpose; storing it in managed state would buy nothing,
            // process exit does not run destructors either way.
            std::mem::forget(guard);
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
            // A pre-multi-account install moves into its account slot before
            // the manager reads the directories; a failed move must not keep
            // the app from starting (the login can always be redone).
            let cache_media_root = paths.app_cache_dir()?.join("media");
            let _ = tg::migrate_legacy_layout(&paths.app_data_dir()?, &cache_media_root);
            let config_dir = paths.app_config_dir()?;
            let accounts = tg::Accounts::new(
                config_dir.clone(),
                paths.app_data_dir()?,
                cache_media_root.clone(),
            );
            accounts.set_app(app.handle().clone());
            app.manage(accounts);
            let scam_registry = scam_registry::ScamRegistry::new(config_dir.clone());
            app.manage(scam_registry);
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
            // Reclaim upload staging temp files abandoned by a previous session.
            tauri::async_runtime::spawn_blocking(actions::prune_staging);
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
            mem::show_in_title(app.handle().clone());
            // A missing tray is not fatal: the app then quits when closed.
            let _ = tray::init(app.handle());
            // The main window has `create: false` in `tauri.conf.json` so
            // starting into the tray never spawns WebView2 at all.
            let minimized = std::env::args().any(|arg| arg == tray::MINIMIZED_ARG);
            if !minimized || !tray::available() {
                tray::show_main(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Resized(_) => {
                if window.label() == "main" {
                    webview::on_resized(window);
                    // Restore from minimize fires Resized: wake the title task
                    // so it leaves its tray pause promptly (it re-checks visibility).
                    mem::wake();
                }
            }
            tauri::WindowEvent::Moved(pos) => {
                if window.label() == round_window::ROUND_WINDOW_LABEL {
                    if let Some(state) =
                        window.app_handle().try_state::<round_window::RoundWindowState>()
                    {
                        let sf = window.scale_factor().ok().filter(|s| *s > 0.0).unwrap_or(1.0);
                        let logical_x = (pos.x as f64 / sf).round() as i32;
                        let logical_y = (pos.y as f64 / sf).round() as i32;
                        let monitor = window.current_monitor().ok().flatten();
                        let scale = state.geometry().scale;
                        let (clamped_x, clamped_y) = round_window::clamp_logical_position(
                            window.app_handle(),
                            monitor,
                            logical_x,
                            logical_y,
                            scale,
                        );
                        state.update_position_in_memory(clamped_x, clamped_y);
                    }
                }
            }
            #[cfg(windows)]
            tauri::WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                if let Ok(hwnd) = window.hwnd() {
                    windows_shell::clear(hwnd);
                }
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == "main" {
                    webview::on_destroyed(window);
                    // Window gone: let the title task re-evaluate and park at once.
                    mem::wake();
                } else if window.label() == round_window::ROUND_WINDOW_LABEL {
                    if let Some(state) =
                        window.app_handle().try_state::<round_window::RoundWindowState>()
                    {
                        state.set_latest_session(None);
                        state.persist_geometry();
                    }
                    let _ = window.app_handle().emit("round:closed", ());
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
            commands::accounts_cancel_add,
            commands::accounts_logout,
            commands::cached_dialogs,
            commands::load_dialogs,
            commands::cached_history,
            commands::quote_previews,
            commands::history,
            commands::prefetch_history,
            commands::messages_around,
            commands::send_message,
            commands::mark_read,
            commands::message_image,
            commands::avatar,
            commands::custom_emoji,
            commands::message_file,
            commands::cancel_download,
            commands::deleted_media_path,
            commands::save_file,
            commands::peer_info,
            commands::peer_presence,
            commands::shared_media,
            commands::pinned_summary,
            commands::set_muted,
            commands::contacts,
            commands::set_active_chat,
            commands::set_unread,
            commands::set_desktop_appearance,
            commands::send_file,
            commands::send_voice,
            commands::upload_file,
            commands::stage_file,
            commands::send_album,
            commands::set_typing,
            commands::folders,
            commands::save_folder,
            commands::delete_folder,
            commands::reorder_folders,
            commands::cache_size,
            commands::clear_cache,
            commands::search_chat,
            commands::search_global,
            commands::search_people,
            commands::resolve_username,
            commands::pin_dialog,
            commands::mark_unread,
            commands::archive_dialog,
            commands::clear_history,
            commands::delete_chat,
            commands::react,
            commands::allowed_reactions,
            commands::message_reactions_list,
            commands::message_read_at,
            commands::message_read_participants,
            commands::get_discussion_message,
            commands::get_replies,
            commands::edit_message,
            commands::delete_messages,
            commands::pin_message,
            commands::forward_messages,
            commands::subscribe,
            commands::get_settings,
            commands::set_setting,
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
            commands::message_details_export,
            commands::message_technical_details,
            commands::list_local_message_pins,
            commands::set_local_message_pin,
            commands::clear_local_message_pins,
            commands::open_checked_external_url,
            commands::scam_registry_import,
            commands::scam_registry_lookup,
            commands::scam_registry_status,
            commands::scam_registry_clear,
            commands::round_window_open,
            commands::round_window_update,
            commands::round_window_close,
            commands::round_window_command,
            commands::list_local_media_folders,
            commands::list_local_media,
            commands::read_local_media_bytes,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            #[cfg(windows)]
            if matches!(&event, tauri::RunEvent::ExitRequested { code: Some(_), .. }) {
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
                if tray::available() {
                    api.prevent_exit();
                }
            }
        });
}

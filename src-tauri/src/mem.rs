//! Honest memory figure for the status bar: this process plus every
//! descendant, because the WebView runs in child processes that a plain RSS
//! reading of the main process would hide.

use std::collections::HashSet;

#[derive(Clone, Copy)]
pub struct MemInfo {
    /// Windows: private working set (the Task Manager "Memory" column).
    /// Linux: PSS, which splits shared pages fairly between processes.
    pub bytes: u64,
    pub processes: u32,
}

/// Unread messages in unmuted chats, as last reported by the window.
pub static UNREAD: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// How often the title is refreshed while the window is on screen.
const TITLE_EVERY: std::time::Duration = std::time::Duration::from_secs(3);

/// How often the process tree behind the figure is rebuilt from a full
/// system snapshot. The WebView's children are long-lived — the tree only
/// changes when a renderer or the GPU process (re)starts — so snapshot +
/// walk rerun on this interval, or sooner when a cached process dies, and
/// never on every title tick.
const TREE_REWALK_EVERY: std::time::Duration = std::time::Duration::from_secs(30);

/// Wakes the title task out of its tray pause. Signalled whenever the window
/// is shown or restored (see `lib.rs` window events and `tray::show_main`).
/// The task re-checks visibility on every iteration, so a wake only shortens
/// the latency of leaving the pause — it is never the sole source of truth.
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Signals the title task that the window may have become visible. Cheap and
/// idempotent: with no parked waiter `notify_waiters` is a no-op, so calling it
/// on every resize/restore costs nothing and cannot leak a stale permit.
pub fn wake() {
    WAKE.notify_waiters();
}

/// Whether the main window exists, is visible and is not minimized. Errors are
/// treated conservatively (missing/unqueryable window => not visible) so the
/// task pauses rather than spinning on a window it cannot inspect.
fn window_visible<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    use tauri::Manager;
    app.get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true))
        .unwrap_or(false)
}

/// Parks the task with NO timer until a wake signal arrives — zero wakeups
/// while the window is hidden, minimized or destroyed. The waiter is registered
/// (`enable`) before the final visibility re-check, so a signal that lands
/// between the check and the await cannot be lost; if the window appeared in
/// that gap the re-check skips the await entirely.
async fn pause_until_wake<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    pause_on(&WAKE, || window_visible(app)).await;
}

/// The runtime-free core of `pause_until_wake`: parks on `notify` unless
/// `visible` reports the window back already. Split out so tests can pin the
/// enable-before-check ordering and the no-timer park without a Tauri app.
async fn pause_on(notify: &tokio::sync::Notify, visible: impl Fn() -> bool) {
    let notified = notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if !visible() {
        notified.await;
    }
}

/// Keeps "Oxigram — 64 МБ ОЗУ" in the main window's title. A Tokio task (no
/// dedicated OS thread / stack) that ticks every `TITLE_EVERY` while the window
/// is on screen and parks on `WAKE` — without any timer — while it is not.
pub fn show_in_title<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        use tauri::Manager;
        let mut shown = String::new();
        // Cached pid list of the process tree, stamped with the moment it
        // was last built from a full snapshot (see `usage_cached`).
        let mut tree: Option<(std::time::Instant, Vec<u32>)> = None;
        loop {
            let Some(window) = app.get_webview_window("main") else {
                shown.clear();
                pause_until_wake(&app).await;
                continue;
            };
            if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
                shown.clear();
                pause_until_wake(&app).await;
                continue;
            }
            let (next_tree, info) = match tauri::async_runtime::spawn_blocking(move || {
                let info = usage_cached(&mut tree);
                (tree, info)
            })
            .await
            {
                Ok(res) => res,
                Err(_) => (None, None),
            };
            tree = next_tree;
            if let Some(info) = info {
                let unread = UNREAD.load(std::sync::atomic::Ordering::Relaxed);
                let count = if unread > 0 { format!(" ({unread})") } else { String::new() };
                let title = format!("Oxigram{count} — {} МБ ОЗУ", info.bytes / (1024 * 1024));
                if title != shown && window.set_title(&title).is_ok() {
                    shown = title;
                }
            }
            // Visible: sample on the fixed cadence. Visibility is re-checked at
            // the top of every iteration, so hiding the window is noticed within
            // one tick even without a signal.
            tokio::time::sleep(TITLE_EVERY).await;
        }
    });
}

/// `None` on platforms where the process tree cannot be measured.
// Public measurement seam exercised by tests; the title loop uses the
// caching variant below, so this one is dead in production builds.
#[allow(dead_code)]
pub fn usage() -> Option<MemInfo> {
    imp::usage()
}

/// One pass over a known tree: which pids are still alive, plus the sum of
/// their memory counters. Folding the liveness probe and the measurement into
/// a single pass means one process handle (Windows) / one /proc visit (Linux)
/// per pid per tick instead of two.
struct TreeProbe {
    alive: HashSet<u32>,
    memory: Option<MemInfo>,
}

/// Measures the process tree for the title loop, reusing the cached pid list
/// unless it went stale. While the cached tree is reused the per-pid counters
/// are read fresh every tick; an aged-out tree is replaced from a new snapshot
/// without probing its old pids at all.
fn usage_cached(cached: &mut Option<(std::time::Instant, Vec<u32>)>) -> Option<MemInfo> {
    usage_cached_with(cached, imp::probe, imp::build_tree)
}

/// `usage_cached` over injected probe/build steps, so tests can pin which tree
/// each tick measures without a real process snapshot.
fn usage_cached_with(
    cached: &mut Option<(std::time::Instant, Vec<u32>)>,
    probe: impl Fn(&[u32]) -> TreeProbe,
    build: impl Fn() -> Option<Vec<u32>>,
) -> Option<MemInfo> {
    if let Some((built, pids)) = cached {
        // Aged out: a fresh snapshot is due whatever liveness says, so skip the
        // old tree's probe entirely — its memory figure is about to be
        // discarded and only its liveness mattered. An old tree is therefore
        // never measured on the rebuild tick.
        if built.elapsed() < TREE_REWALK_EVERY {
            let probed = probe(pids);
            if !needs_resnapshot(built.elapsed(), pids, &probed.alive) {
                return probed.memory;
            }
        }
    }
    // Stale (aged out or a cached process died) or first run: rebuild from a
    // full snapshot and probe the fresh tree.
    let pids = build()?;
    let probed = probe(&pids);
    *cached = Some((std::time::Instant::now(), pids));
    probed.memory
}

/// Pure decision for `usage_cached`: the cached tree must be rebuilt from a
/// fresh snapshot when it is older than `TREE_REWALK_EVERY` (new children
/// must eventually show up) or when a known process has died (its memory
/// must stop counting at once). Pure so tests can pin both conditions
/// without timings.
fn needs_resnapshot(
    cached_age: std::time::Duration,
    known_pids: &[u32],
    alive: &HashSet<u32>,
) -> bool {
    cached_age >= TREE_REWALK_EVERY || known_pids.iter().any(|pid| !alive.contains(pid))
}

/// Collects `root` and all of its descendants from `(pid, parent_pid)` pairs.
#[cfg(any(windows, target_os = "linux", test))]
fn descendants(root: u32, processes: &[(u32, u32)]) -> Vec<u32> {
    // Membership goes through a HashSet: a Vec::contains per candidate made
    // the walk quadratic in the tree size on top of the process count.
    let mut tree = vec![root];
    let mut seen: HashSet<u32> = tree.iter().copied().collect();
    let mut next = 0;
    while next < tree.len() {
        let parent = tree[next];
        next += 1;
        for &(pid, parent_pid) in processes {
            if parent_pid == parent && pid != parent && seen.insert(pid) {
                tree.push(pid);
            }
        }
    }
    tree
}

#[cfg(windows)]
mod imp {
    use std::collections::HashSet;
    use std::mem::{size_of, zeroed};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    use super::{MemInfo, TreeProbe, descendants};

    pub fn usage() -> Option<MemInfo> {
        probe(&build_tree()?).memory
    }

    /// The process tree from a full system snapshot: root + descendants.
    pub fn build_tree() -> Option<Vec<u32>> {
        Some(descendants(std::process::id(), &snapshot()?))
    }

    /// Liveness + memory in ONE OpenProcess pass per pid. A null handle means
    /// the pid is dead (excluded from the sum and from `alive`, so the caller
    /// rebuilds the tree this tick). A valid handle is reused for the memory
    /// query and closed exactly once.
    pub fn probe(pids: &[u32]) -> TreeProbe {
        let mut alive = HashSet::new();
        let mut info = MemInfo {
            bytes: 0,
            processes: 0,
        };
        for &pid in pids {
            // SAFETY: plain Win32 calls; each opened handle is closed before
            // the next iteration, and the counters structs are zeroed/sized.
            unsafe {
                let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if handle.is_null() {
                    continue;
                }
                alive.insert(pid);
                if let Some(bytes) = working_set(handle) {
                    info.bytes += bytes;
                    info.processes += 1;
                }
                CloseHandle(handle);
            }
        }
        TreeProbe {
            alive,
            memory: (info.processes > 0).then_some(info),
        }
    }

    fn snapshot() -> Option<Vec<(u32, u32)>> {
        // SAFETY: plain Win32 calls; `entry` is a properly sized, zeroed
        // PROCESSENTRY32W and the snapshot handle is closed before returning.
        unsafe {
            let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if handle == INVALID_HANDLE_VALUE {
                return None;
            }
            let mut entry: PROCESSENTRY32W = zeroed();
            entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

            let mut processes = Vec::with_capacity(256);
            let mut more = Process32FirstW(handle, &mut entry);
            while more != 0 {
                processes.push((entry.th32ProcessID, entry.th32ParentProcessID));
                more = Process32NextW(handle, &mut entry);
            }
            CloseHandle(handle);
            Some(processes)
        }
    }

    /// Reads the private working set on an ALREADY-OPEN handle (no open/close
    /// here — the caller owns the handle). EX2 first, basic struct fallback for
    /// Windows builds older than 10 22H2.
    fn working_set(handle: HANDLE) -> Option<u64> {
        // SAFETY: the counters structs are zeroed, sized via `cb`, and outlive
        // the calls; `handle` is a live process handle owned by the caller.
        unsafe {
            let mut ex2: PROCESS_MEMORY_COUNTERS_EX2 = zeroed();
            ex2.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
            if K32GetProcessMemoryInfo(handle, (&raw mut ex2).cast(), ex2.cb) != 0 {
                return Some(ex2.PrivateWorkingSetSize as u64);
            }
            let mut basic: PROCESS_MEMORY_COUNTERS = zeroed();
            basic.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            (K32GetProcessMemoryInfo(handle, &mut basic, basic.cb) != 0)
                .then_some(basic.WorkingSetSize as u64)
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use std::collections::HashSet;
    use std::fs;

    use super::{MemInfo, TreeProbe, descendants};

    pub fn usage() -> Option<MemInfo> {
        probe(&build_tree()?).memory
    }

    /// The process tree from a full system snapshot: root + descendants.
    pub fn build_tree() -> Option<Vec<u32>> {
        Some(descendants(std::process::id(), &snapshot()?))
    }

    /// Liveness + memory in one /proc pass per pid: a vanished /proc entry
    /// means the pid is dead; otherwise its PSS is read in the same visit.
    /// (Two short reads — existence then Pss — but a single logical pass, no
    /// separate liveness sweep.)
    pub fn probe(pids: &[u32]) -> TreeProbe {
        let mut alive = HashSet::new();
        let mut info = MemInfo {
            bytes: 0,
            processes: 0,
        };
        for &pid in pids {
            if !std::path::Path::new(&format!("/proc/{pid}")).exists() {
                continue;
            }
            alive.insert(pid);
            if let Some(bytes) = proportional_set_size(pid) {
                info.bytes += bytes;
                info.processes += 1;
            }
        }
        TreeProbe {
            alive,
            memory: (info.processes > 0).then_some(info),
        }
    }

    fn snapshot() -> Option<Vec<(u32, u32)>> {
        let mut processes = Vec::with_capacity(256);
        for entry in fs::read_dir("/proc").ok()?.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
                continue;
            };
            // The command name may contain spaces and parentheses, so parse
            // from the last ')': " <state> <ppid> ...".
            let parent = stat
                .rsplit_once(')')
                .and_then(|(_, rest)| rest.split_whitespace().nth(1))
                .and_then(|s| s.parse::<u32>().ok());
            if let Some(parent) = parent {
                processes.push((pid, parent));
            }
        }
        Some(processes)
    }

    fn proportional_set_size(pid: u32) -> Option<u64> {
        let kib = |path: String, key: &str| {
            fs::read_to_string(path).ok().and_then(|text| {
                text.lines()
                    .find_map(|line| line.strip_prefix(key))
                    .and_then(|rest| rest.split_whitespace().next()?.parse::<u64>().ok())
            })
        };
        kib(format!("/proc/{pid}/smaps_rollup"), "Pss:")
            .or_else(|| kib(format!("/proc/{pid}/status"), "VmRSS:"))
            .map(|kib| kib * 1024)
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod imp {
    use std::collections::HashSet;

    use super::{MemInfo, TreeProbe};

    pub fn usage() -> Option<MemInfo> {
        None
    }

    // Nothing is measurable on this platform: the stubs keep the caching
    // title loop compiling and permanently report "nothing to show".
    pub fn build_tree() -> Option<Vec<u32>> {
        None
    }

    pub fn probe(_pids: &[u32]) -> TreeProbe {
        TreeProbe {
            alive: HashSet::new(),
            memory: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descendants_follow_the_whole_subtree() {
        // 1 -> 2 -> 4, 1 -> 3, unrelated 9 -> 10, and a self-parented 0.
        let processes = [(0, 0), (1, 0), (2, 1), (3, 1), (4, 2), (9, 0), (10, 9)];
        let mut tree = descendants(1, &processes);
        tree.sort_unstable();
        assert_eq!(tree, [1, 2, 3, 4]);
    }

    #[test]
    fn tree_cache_rebuilds_on_age_expiry_or_death() {
        let known = [1, 2, 3];
        let alive: HashSet<u32> = known.into_iter().collect();
        // Fresh cache, every known process alive: keep reusing the tree.
        assert!(!needs_resnapshot(std::time::Duration::from_secs(1), &known, &alive));
        // Older than the rewalk interval: rebuild so new children appear.
        assert!(needs_resnapshot(TREE_REWALK_EVERY, &known, &alive));
        // A cached process died: rebuild at once, without waiting 30 s.
        let alive: HashSet<u32> = [1, 3].into_iter().collect();
        assert!(needs_resnapshot(std::time::Duration::from_secs(1), &known, &alive));
    }

    /// An aged-out tree is never measured: the rebuild is due regardless, so
    /// only the fresh tree reaches the probe and supplies the figure.
    #[test]
    fn rebuild_tick_skips_the_aged_tree_probe() {
        use std::cell::RefCell;

        let fresh = vec![std::process::id()];
        let aged = std::time::Instant::now()
            .checked_sub(TREE_REWALK_EVERY)
            .expect("the clock can express 30 s ago");
        let mut cached = Some((aged, vec![10u32, 11]));
        let probed: RefCell<Vec<Vec<u32>>> = RefCell::new(Vec::new());
        let info = usage_cached_with(
            &mut cached,
            |pids| {
                probed.borrow_mut().push(pids.to_vec());
                TreeProbe {
                    alive: pids.iter().copied().collect(),
                    memory: Some(MemInfo { bytes: 42, processes: 1 }),
                }
            },
            || Some(fresh.clone()),
        );
        assert_eq!(
            probed.into_inner(),
            vec![fresh],
            "only the fresh tree is probed on a rebuild tick"
        );
        assert_eq!(info.expect("the fresh probe supplies the figure").bytes, 42);
        assert_eq!(cached.expect("the fresh tree replaces the aged one").1, vec![std::process::id()]);
    }

    /// `pause_on` must park with no timer until a wake, and the wake must leave
    /// the park.
    #[tokio::test]
    async fn pause_on_parks_without_a_timer_until_woken() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Duration;

        let notify = Arc::new(tokio::sync::Notify::new());
        let woken = Arc::new(AtomicBool::new(false));
        let (task_notify, task_woken) = (Arc::clone(&notify), Arc::clone(&woken));
        let task = tokio::spawn(async move {
            pause_on(&task_notify, || false).await;
            task_woken.store(true, Ordering::SeqCst);
        });
        // No timer may finish it: only a wake does.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!woken.load(Ordering::SeqCst), "the park must not time out");
        notify.notify_waiters();
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("a wake leaves the park")
            .unwrap();
        assert!(woken.load(Ordering::SeqCst));
    }

    /// A wake that arrives between `enable` and the visibility re-check is not
    /// lost: the closure fires the signal and reports "not visible", and the
    /// parked await must return at once.
    #[tokio::test]
    async fn pause_on_keeps_a_wake_that_lands_during_the_recheck() {
        use std::time::Duration;

        let notify = tokio::sync::Notify::new();
        tokio::time::timeout(
            Duration::from_secs(1),
            pause_on(&notify, || {
                notify.notify_waiters();
                false
            }),
        )
        .await
        .expect("the re-check signal must wake the already-enabled waiter");
    }

    /// Visible already: no signal is needed, so the call returns immediately.
    #[tokio::test]
    async fn pause_on_does_not_park_when_visible() {
        use std::time::Duration;

        let notify = tokio::sync::Notify::new();
        tokio::time::timeout(Duration::from_secs(1), pause_on(&notify, || true))
            .await
            .expect("a visible window skips the await");
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn measures_at_least_this_process() {
        let info = usage().expect("memory usage is available on this platform");
        assert!(info.processes >= 1);
        assert!(info.bytes > 0);
    }

    /// The combined probe must agree with itself: this process is alive, its
    /// memory is counted, and no more processes are counted than are alive.
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn probe_reports_alive_and_memory_in_one_pass() {
        let tree = imp::build_tree().expect("process tree is available on this platform");
        let probe = imp::probe(&tree);
        assert!(probe.alive.contains(&std::process::id()));
        let info = probe.memory.expect("at least this process is measurable");
        assert!(info.processes >= 1);
        assert!(info.bytes > 0);
        assert!(info.processes as usize <= probe.alive.len());
        // A fresh, fully-alive tree must not demand a resnapshot.
        assert!(!needs_resnapshot(std::time::Duration::ZERO, &tree, &probe.alive));
    }
}

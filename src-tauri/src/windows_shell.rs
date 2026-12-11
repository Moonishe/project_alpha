use std::path::Path;
use std::sync::Mutex;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, PROPERTYKEY, WPARAM},
        Media::Audio::{
            Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator, MMDeviceEnumerator, eMultimedia,
            eRender,
        },
        System::{
            Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize},
            Com::StructuredStorage::PROPVARIANT,
            Variant::VT_LPWSTR,
        },
        UI::Shell::{
            Common::{IObjectArray, IObjectCollection},
            DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW,
            PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow},
            SHStrDupW, ShellLink,
        },
        UI::WindowsAndMessaging::{
            CreateIcon, DestroyIcon, HICON, ICON_BIG, SendMessageW,
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_MONITOR, WDA_NONE, WM_SETICON,
        },
    },
    core::{GUID, HSTRING, Result},
};

// System.AppUserModel properties from the Windows Shell property schema.
const APP_MODEL: GUID = GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3);
const RELAUNCH_COMMAND: PROPERTYKEY = PROPERTYKEY {
    fmtid: APP_MODEL,
    pid: 2,
};
const RELAUNCH_ICON: PROPERTYKEY = PROPERTYKEY {
    fmtid: APP_MODEL,
    pid: 3,
};
const RELAUNCH_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: APP_MODEL,
    pid: 4,
};
const APP_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: APP_MODEL,
    pid: 5,
};
// System.Title ({F29F85E0-4FF9-1068-AB91-08002B27B3D9}, 2) for Windows Jump List task labels.
const PKEY_TITLE: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xf29f85e0_4ff9_1068_ab91_08002b27b3d9),
    pid: 2,
};

/// Registers native Windows Taskbar Jump List quick actions pointing back to this executable.
/// Each task passes a clean `--action=<id>` flag handled on cold start and single-instance wake.
pub fn install_jump_list(app_id: &str, exe: &Path, icon_id: u16) -> Result<()> {
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let need_uninit = hr.is_ok();
    struct CoGuard(bool);
    impl Drop for CoGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
    let _guard = CoGuard(need_uninit);

    let list: ICustomDestinationList =
        unsafe { CoCreateInstance(&DestinationList, None, CLSCTX_ALL)? };
    unsafe { list.SetAppID(&HSTRING::from(app_id))? };

    let mut min_slots: u32 = 0;
    let _removed: IObjectArray = unsafe { list.BeginList(&mut min_slots)? };

    let collection: IObjectCollection =
        unsafe { CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_ALL)? };

    let tasks = [
        ("Избранное", "--action=saved", "Открыть Избранное"),
        ("Переключить Ghost Мод", "--action=toggle-ghost", "Включить или выключить Ghost Мод"),
        ("Режим стримера", "--action=toggle-streamer", "Скрыть личные данные на экране"),
    ];

    let exe_w = HSTRING::from(exe.as_os_str());
    for (title, args, desc) in tasks {
        let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_ALL)? };
        unsafe {
            link.SetPath(&exe_w)?;
            link.SetArguments(&HSTRING::from(args))?;
            link.SetDescription(&HSTRING::from(desc))?;
            link.SetIconLocation(&exe_w, -(icon_id as i32))?;
            let store: IPropertyStore = windows::core::Interface::cast(&link)?;
            set_text(&store, &PKEY_TITLE, title)?;
            store.Commit()?;
            collection.AddObject(&link)?;
        }
    }

    let array: IObjectArray = windows::core::Interface::cast(&collection)?;
    unsafe {
        list.AddUserTasks(&array)?;
        list.CommitList()?;
    }
    Ok(())
}

pub fn assign(hwnd: HWND, app_id: &str, name: &str, exe: &Path, icon_id: u16) -> Result<()> {
    let store = unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd)? };
    let command = format!("\"{}\"", exe.display());
    // Windows Shell's RelaunchIconResource expects `<path>,-<id>` without
    // quotes unless the path itself contains a comma that PathParseIconLocationW
    // would otherwise split on.
    let icon = if exe.to_string_lossy().contains(',') {
        format!("{command},-{icon_id}")
    } else {
        format!("{},-{icon_id}", exe.display())
    };
    // Set all relaunch fields before the ID makes the window visible to the Shell as this app.
    for (key, value) in [
        (RELAUNCH_COMMAND, command.as_str()),
        (RELAUNCH_NAME, name),
        (RELAUNCH_ICON, icon.as_str()),
        (APP_ID, app_id),
    ] {
        if let Err(error) = set_text(&store, &key, value) {
            clear_properties(&store);
            return Err(error);
        }
    }
    Ok(())
}

fn set_text(store: &IPropertyStore, key: &PROPERTYKEY, value: &str) -> Result<()> {
    let mut prop = PROPVARIANT::default();
    // SHStrDupW allocates the LPWSTR with the allocator PropVariantClear expects.
    let text = unsafe { SHStrDupW(&HSTRING::from(value))? };
    let inner = unsafe { &mut prop.Anonymous.Anonymous };
    inner.vt = VT_LPWSTR;
    inner.Anonymous.pwszVal = text;
    unsafe { store.SetValue(key, &prop) }
}

fn clear_properties(store: &IPropertyStore) {
    let empty = PROPVARIANT::default();
    for key in [RELAUNCH_COMMAND, RELAUNCH_ICON, RELAUNCH_NAME, APP_ID] {
        let _ = unsafe { store.SetValue(&key, &empty) };
    }
}

static MAIN_WINDOW_HICON: Mutex<Option<usize>> = Mutex::new(None);

/// Sets `ICON_BIG` (Windows 11 taskbar + Alt+Tab) on `hwnd` from an RGBA square buffer.
/// `tauri-runtime-wry`'s `window.set_icon()` only sets `ICON_SMALL`, leaving the taskbar
/// icon blank on lazily-created windows (`create: false`).
pub fn set_taskbar_icon_rgba(hwnd: HWND, rgba: &[u8], side: u32) -> Result<()> {
    let expected = (side as usize)
        .saturating_mul(side as usize)
        .saturating_mul(4);
    if side == 0 || rgba.len() != expected {
        return Ok(());
    }
    let mut bgra = rgba.to_vec();
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    // For 32bpp ARGB/BGRA Win32 icons, an all-zero 1bpp AND mask (DWORD-aligned scanlines)
    // delegates transparency cleanly to the per-pixel alpha channel without jagged 1-bit halos.
    let mask_stride = ((side as usize).saturating_add(31) / 32) * 4;
    let and_mask = vec![0u8; mask_stride.saturating_mul(side as usize)];
    let hicon = unsafe {
        CreateIcon(
            None,
            side as i32,
            side as i32,
            1,
            32,
            and_mask.as_ptr(),
            bgra.as_ptr(),
        )?
    };
    unsafe {
        SendMessageW(
            hwnd,
            WM_SETICON,
            Some(WPARAM(ICON_BIG as usize)),
            Some(LPARAM(hicon.0 as isize)),
        );
    }
    let prev = MAIN_WINDOW_HICON
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .replace(hicon.0 as usize);
    if let Some(old_raw) = prev {
        unsafe {
            let _ = DestroyIcon(HICON(old_raw as *mut std::ffi::c_void));
        }
    }
    Ok(())
}

pub fn clear(hwnd: HWND) {
    if let Ok(store) = unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd) } {
        clear_properties(&store);
    }
    let prev = MAIN_WINDOW_HICON
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take();
    if let Some(old_raw) = prev {
        unsafe {
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_BIG as usize)), Some(LPARAM(0)));
            let _ = DestroyIcon(HICON(old_raw as *mut std::ffi::c_void));
        }
    }
}

/// Applies Win32 screen-capture protection to a top-level HWND:
/// `0` = normal (`WDA_NONE`), `1` = black in capture (`WDA_MONITOR`),
/// `2` = hidden from capture (`WDA_EXCLUDEFROMCAPTURE`, falling back to `WDA_MONITOR`).
pub fn set_capture_protection(hwnd: HWND, mode: u8) -> Result<()> {
    let affinity = match mode {
        1 => WDA_MONITOR,
        2 => WDA_EXCLUDEFROMCAPTURE,
        0 => WDA_NONE,
        _ => return Err(windows::Win32::Foundation::E_INVALIDARG.into()),
    };
    let res = unsafe { SetWindowDisplayAffinity(hwnd, affinity) };
    if res.is_err() && mode == 2 {
        return unsafe { SetWindowDisplayAffinity(hwnd, WDA_MONITOR) };
    }
    res
}

struct RecordingMute {
    endpoint: Vec<u16>, // NUL-terminated, as required by GetDevice.
    was_muted: bool,
}

static RECORDING_MUTE_LOCK: Mutex<Option<RecordingMute>> = Mutex::new(None);
static RECORDING_MUTE_RECOVERY_PATH: std::sync::OnceLock<std::path::PathBuf> =
    std::sync::OnceLock::new();

fn encode_endpoint_marker(endpoint: &[u16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(endpoint.len() * 2);
    for &unit in endpoint {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn decode_endpoint_marker(bytes: &[u8]) -> Option<Vec<u16>> {
    if bytes.len() < 2 || bytes.len() % 2 != 0 || bytes.len() > 2048 {
        return None;
    }
    let mut out: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    if out.last().copied() != Some(0) {
        out.push(0);
    }
    Some(out)
}

/// Registers the crash-recovery marker path and unmutes any audio endpoint left
/// muted by a previous process crash during voice recording.
pub fn init_recording_mute_recovery(config_dir: &std::path::Path) {
    let marker = config_dir.join("recording_mute.flag");
    let _ = RECORDING_MUTE_RECOVERY_PATH.set(marker.clone());
    let Ok(bytes) = std::fs::read(&marker) else {
        return;
    };
    let Some(endpoint) = decode_endpoint_marker(&bytes) else {
        let _ = std::fs::remove_file(&marker);
        return;
    };
    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
    let _com = ComGuard(com_hr.is_ok());
    let Ok(enumerator) = (unsafe {
        CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
    }) else {
        return;
    };
    let Ok(device) = (unsafe {
        enumerator.GetDevice(windows::core::PCWSTR(endpoint.as_ptr()))
    }) else {
        return;
    };
    if let Ok(volume) = unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
        if unsafe { volume.SetMute(false, std::ptr::null()) }.is_ok() {
            let _ = std::fs::remove_file(&marker);
        }
    }
}

fn persist_mute_marker(endpoint: Option<&[u16]>) {
    let Some(path) = RECORDING_MUTE_RECOVERY_PATH.get() else {
        return;
    };
    match endpoint {
        Some(units) => {
            let _ = std::fs::write(path, encode_endpoint_marker(units));
        }
        None => {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(crate) fn compute_mute_transition(
    already_applied: bool,
    system_was_muted: bool,
    current_hw_muted: bool,
    requested_mute: bool,
) -> (bool, bool, Option<bool>) {
    if requested_mute {
        if already_applied {
            return (true, system_was_muted, None);
        }
        if current_hw_muted {
            (true, true, None)
        } else {
            (true, false, Some(true))
        }
    } else if already_applied {
        if system_was_muted {
            (false, false, None)
        } else {
            (false, false, Some(false))
        }
    } else {
        (false, false, None)
    }
}

pub fn set_recording_system_mute(muted: bool) {
    let Ok(mut recording) = RECORDING_MUTE_LOCK.lock() else {
        return;
    };
    if muted == recording.is_some() {
        return;
    }
    if !muted && recording.as_ref().is_some_and(|r| r.was_muted) {
        // We never changed this endpoint; there is nothing to restore.
        *recording = None;
        return;
    }

    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
    let _com = ComGuard(com_hr.is_ok());

    let keep_record_on_error = !muted && recording.as_ref().is_some_and(|r| !r.was_muted);
    let Ok(enumerator) = (unsafe {
        CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
    }) else {
        if !muted && !keep_record_on_error {
            *recording = None;
        }
        return;
    };
    let device = match recording.as_ref() {
        Some(r) => unsafe {
            enumerator.GetDevice(windows::core::PCWSTR(r.endpoint.as_ptr()))
        },
        None => unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) },
    };
    let Ok(device) = device else {
        if !muted && !keep_record_on_error {
            *recording = None;
        }
        return;
    };
    let Ok(volume) = (unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) }) else {
        if !muted && !keep_record_on_error {
            *recording = None;
        }
        return;
    };
    let Ok(current) = (unsafe { volume.GetMute() }) else {
        if !muted && !keep_record_on_error {
            *recording = None;
        }
        return;
    };
    let current = current.as_bool();
    let (_, was_muted, action) = compute_mute_transition(
        recording.is_some(), recording.as_ref().is_some_and(|r| r.was_muted),
        current, muted,
    );
    let next = if muted {
        let Ok(id) = (unsafe { device.GetId() }) else { return };
        if id.is_null() {
            return;
        }
        // Copy before freeing; retain the opaque UTF-16 units without transcoding.
        let mut endpoint = unsafe { id.as_wide() }.to_vec();
        unsafe {
            windows::Win32::System::Com::CoTaskMemFree(Some(id.0.cast()));
        }
        endpoint.push(0);
        Some(RecordingMute { endpoint, was_muted })
    } else {
        None
    };
    if let Some(target) = action.filter(|&target| target != current) {
        if unsafe { volume.SetMute(target, std::ptr::null()) }.is_err() {
            return;
        }
        if target {
            if let Some(rec) = next.as_ref() {
                persist_mute_marker(Some(&rec.endpoint));
            }
        } else {
            persist_mute_marker(None);
        }
    } else if !muted {
        persist_mute_marker(None);
    }
    *recording = next;
}

/// Parses Windows `AppsUseLightTheme` DWORD (`0` = dark, `1` = light).
pub(crate) fn parse_apps_use_light_theme(raw: u32) -> Option<bool> {
    match raw {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

/// Reads the Windows user app theme preference from
/// `HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize\AppsUseLightTheme`.
/// Returns `Some(true)` for Light, `Some(false)` for Dark, or `None` when absent/unreadable.
pub fn windows_apps_use_light_theme() -> Option<bool> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};

    // Static UTF-16 NUL-terminated key and value names avoid per-call allocation.
    const SUBKEY: &[u16] = &[
        b'S' as u16, b'o' as u16, b'f' as u16, b't' as u16, b'w' as u16, b'a' as u16, b'r' as u16, b'e' as u16,
        b'\\' as u16,
        b'M' as u16, b'i' as u16, b'c' as u16, b'r' as u16, b'o' as u16, b's' as u16, b'o' as u16, b'f' as u16, b't' as u16,
        b'\\' as u16,
        b'W' as u16, b'i' as u16, b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16, b's' as u16,
        b'\\' as u16,
        b'C' as u16, b'u' as u16, b'r' as u16, b'r' as u16, b'e' as u16, b'n' as u16, b't' as u16,
        b'V' as u16, b'e' as u16, b'r' as u16, b's' as u16, b'i' as u16, b'o' as u16, b'n' as u16,
        b'\\' as u16,
        b'T' as u16, b'h' as u16, b'e' as u16, b'm' as u16, b'e' as u16, b's' as u16,
        b'\\' as u16,
        b'P' as u16, b'e' as u16, b'r' as u16, b's' as u16, b'o' as u16, b'n' as u16, b'a' as u16, b'l' as u16, b'i' as u16, b'z' as u16, b'e' as u16,
        0,
    ];
    const VALUE: &[u16] = &[
        b'A' as u16, b'p' as u16, b'p' as u16, b's' as u16,
        b'U' as u16, b's' as u16, b'e' as u16,
        b'L' as u16, b'i' as u16, b'g' as u16, b'h' as u16, b't' as u16,
        b'T' as u16, b'h' as u16, b'e' as u16, b'm' as u16, b'e' as u16,
        0,
    ];

    let mut data: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            SUBKEY.as_ptr(),
            VALUE.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS || size != std::mem::size_of::<u32>() as u32 {
        return None;
    }
    parse_apps_use_light_theme(data)
}

fn format_usable_dwm_rgb(alpha: u8, r: u8, g: u8, b: u8) -> Option<String> {
    // Reject fully transparent values (`0x00000000`) and near-black accents that
    // make focus rings and buttons unreadable on dark Liquid Glass surfaces.
    if alpha == 0 || r.max(g).max(b) < 24 {
        return None;
    }
    Some(format!("#{r:02x}{g:02x}{b:02x}"))
}

/// Converts Windows `HKCU\...\DWM\AccentColor` (`0xAABBGGRR`) to `#RRGGBB`,
/// returning `None` for transparent or near-black values.
pub(crate) fn parse_dwm_accent_abgr(dword: u32) -> Option<String> {
    let a = ((dword >> 24) & 0xff) as u8;
    let r = (dword & 0xff) as u8;
    let g = ((dword >> 8) & 0xff) as u8;
    let b = ((dword >> 16) & 0xff) as u8;
    format_usable_dwm_rgb(a, r, g, b)
}

/// Converts Windows `HKCU\...\DWM\ColorizationColor` (`0xAARRGGBB`) to `#RRGGBB`,
/// returning `None` for transparent or near-black values.
pub(crate) fn parse_dwm_colorization_argb(dword: u32) -> Option<String> {
    let a = ((dword >> 24) & 0xff) as u8;
    let r = ((dword >> 16) & 0xff) as u8;
    let g = ((dword >> 8) & 0xff) as u8;
    let b = (dword & 0xff) as u8;
    format_usable_dwm_rgb(a, r, g, b)
}

fn read_hkcu_dword(subkey_nul: &[u16], value_nul: &[u16]) -> Option<u32> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};

    let mut data: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey_nul.as_ptr(),
            value_nul.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast(),
            &mut size,
        )
    };
    (status == ERROR_SUCCESS && size == std::mem::size_of::<u32>() as u32).then_some(data)
}

/// Reads the Windows DWM accent color as `#rrggbb` from `HKCU\Software\Microsoft\Windows\DWM`.
/// Prefers `AccentColor` (`0xAABBGGRR`) and falls back to `ColorizationColor` (`0xAARRGGBB`).
pub fn windows_dwm_accent_hex() -> Option<String> {
    const DWM_SUBKEY: &[u16] = &[
        b'S' as u16, b'o' as u16, b'f' as u16, b't' as u16, b'w' as u16, b'a' as u16, b'r' as u16,
        b'e' as u16, b'\\' as u16, b'M' as u16, b'i' as u16, b'c' as u16, b'r' as u16, b'o' as u16,
        b's' as u16, b'o' as u16, b'f' as u16, b't' as u16, b'\\' as u16, b'W' as u16, b'i' as u16,
        b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16, b's' as u16, b'\\' as u16, b'D' as u16,
        b'W' as u16, b'M' as u16, 0,
    ];
    const ACCENT_VALUE: &[u16] = &[
        b'A' as u16, b'c' as u16, b'c' as u16, b'e' as u16, b'n' as u16, b't' as u16, b'C' as u16,
        b'o' as u16, b'l' as u16, b'o' as u16, b'r' as u16, 0,
    ];
    const COLORIZATION_VALUE: &[u16] = &[
        b'C' as u16, b'o' as u16, b'l' as u16, b'o' as u16, b'r' as u16, b'i' as u16, b'z' as u16,
        b'a' as u16, b't' as u16, b'i' as u16, b'o' as u16, b'n' as u16, b'C' as u16, b'o' as u16,
        b'l' as u16, b'o' as u16, b'r' as u16, 0,
    ];
    if let Some(hex) = read_hkcu_dword(DWM_SUBKEY, ACCENT_VALUE).and_then(parse_dwm_accent_abgr) {
        return Some(hex);
    }
    read_hkcu_dword(DWM_SUBKEY, COLORIZATION_VALUE).and_then(parse_dwm_colorization_argb)
}

const MUI_LANGUAGE_NAME: u32 = 0x8;
const MAX_UI_LANG_BUFFER_CHARS: usize = 32_768;
const MAX_SYSTEM_LOCALE_TAGS: usize = 16;
const MAX_LOCALE_TAG_LEN: usize = 128;
const LOCALE_NAME_MAX_LENGTH: usize = 85;
const MAX_UI_LANG_RETRIES: usize = 3;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetUserPreferredUILanguages(
        dw_flags: u32,
        pul_num_languages: *mut u32,
        pwsz_languages_buffer: *mut u16,
        pcch_languages_buffer: *mut u32,
    ) -> i32;
    fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
}

/// Validates and normalizes an ASCII BCP-47-like locale tag (`_` -> `-`, max 128 bytes).
pub(crate) fn sanitize_locale_tag(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > MAX_LOCALE_TAG_LEN {
        return None;
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let normalized = raw.replace('_', "-");
    let mut subtags = normalized.split('-');
    let primary = subtags.next()?;
    if !(2..=8).contains(&primary.len()) || !primary.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    for sub in subtags {
        if sub.is_empty() || sub.len() > 32 {
            return None;
        }
    }
    Some(normalized)
}

/// Strictly parses a UTF-16 `MULTI_SZ` buffer returned by `GetUserPreferredUILanguages`.
/// Expects `slice` to be truncated to the exact reported code-unit length (including double NUL).
pub(crate) fn parse_utf16_multi_sz_locales(
    slice: &[u16],
    expected_count: u32,
) -> Option<Vec<String>> {
    if slice.len() < 2 || slice[slice.len() - 1] != 0 || slice[slice.len() - 2] != 0 {
        return None;
    }
    if expected_count == 0 {
        return (slice == [0, 0]).then(Vec::new);
    }
    let mut raw_count: u32 = 0;
    let mut tags: Vec<String> = Vec::new();
    let mut seen_lower: Vec<String> = Vec::new();
    let mut pos = 0usize;
    while pos < slice.len() {
        let rel_nul = slice[pos..].iter().position(|&c| c == 0)?;
        if rel_nul == 0 {
            if pos + 1 != slice.len() {
                return None;
            }
            break;
        }
        raw_count = raw_count.checked_add(1)?;
        let decoded = String::from_utf16(&slice[pos..pos + rel_nul]).ok()?;
        if let Some(clean) = sanitize_locale_tag(&decoded) {
            let lower = clean.to_ascii_lowercase();
            if tags.len() < MAX_SYSTEM_LOCALE_TAGS && !seen_lower.contains(&lower) {
                seen_lower.push(lower);
                tags.push(clean);
            }
        }
        pos += rel_nul + 1;
    }
    if raw_count != expected_count {
        return None;
    }
    Some(tags)
}

/// Strictly parses a single NUL-terminated UTF-16 locale string (slice includes trailing NUL).
pub(crate) fn parse_utf16_locale_name(slice: &[u16]) -> Option<String> {
    if slice.len() < 2 || *slice.last()? != 0 {
        return None;
    }
    let body = &slice[..slice.len() - 1];
    if body.contains(&0) {
        return None;
    }
    let decoded = String::from_utf16(body).ok()?;
    sanitize_locale_tag(&decoded)
}

fn windows_preferred_ui_languages() -> Option<Vec<String>> {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, GetLastError};

    for _ in 0..MAX_UI_LANG_RETRIES {
        let mut count: u32 = 0;
        let mut chars: u32 = 0;
        let ok_size = unsafe {
            GetUserPreferredUILanguages(
                MUI_LANGUAGE_NAME,
                &mut count,
                std::ptr::null_mut(),
                &mut chars,
            )
        };
        if ok_size == 0 || chars < 2 || (chars as usize) > MAX_UI_LANG_BUFFER_CHARS {
            return None;
        }
        let cap = chars as usize;
        // Fill with non-zero sentinel so an unwritten tail can never mask a missing NUL terminator.
        let mut buf = vec![0xFFFFu16; cap];
        let mut out_count: u32 = 0;
        let mut written: u32 = cap as u32;
        let ok_read = unsafe {
            GetUserPreferredUILanguages(
                MUI_LANGUAGE_NAME,
                &mut out_count,
                buf.as_mut_ptr(),
                &mut written,
            )
        };
        if ok_read == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_INSUFFICIENT_BUFFER {
                continue;
            }
            return None;
        }
        let written_len = written as usize;
        if written_len < 2 || written_len > cap {
            return None;
        }
        return parse_utf16_multi_sz_locales(&buf[..written_len], out_count);
    }
    None
}

fn windows_default_locale_name() -> Option<String> {
    let mut buf = [0xFFFFu16; LOCALE_NAME_MAX_LENGTH];
    let written = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if written < 2 || (written as usize) > buf.len() {
        return None;
    }
    parse_utf16_locale_name(&buf[..(written as usize)])
}

/// Returns the user's preferred Windows UI language tags in priority order,
/// falling back to the user default locale name when UI languages are unavailable.
pub fn windows_system_locale() -> (Vec<String>, &'static str) {
    if let Some(langs) = windows_preferred_ui_languages() {
        if !langs.is_empty() {
            return (langs, "windows-ui");
        }
    }
    if let Some(tag) = windows_default_locale_name() {
        return (vec![tag], "windows-locale");
    }
    (Vec::new(), "unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::{
        Win32::{
            System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize},
            System::Variant::VT_EMPTY,
            UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_POPUP},
        },
        core::w,
    };

    #[test]
    fn sets_and_clears_the_windows_relaunch_metadata() -> windows::core::Result<()> {
        // A hidden native window can exercise the real Shell property store without a WebView.
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        struct Com;
        impl Drop for Com {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }
        let _com = Com;
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!("project_alpha shell test"),
                WS_POPUP,
                0,
                0,
                0,
                0,
                None,
                None,
                None,
                None,
            )?
        };
        struct Window(HWND);
        impl Drop for Window {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        let _window = Window(hwnd);
        let app_id = "app.project-alpha.shell-test";
        let exe = Path::new(r"C:\Program Files\project_alpha, Desktop\project_alpha-native.exe");
        assign(hwnd, app_id, "project_alpha", exe, 32512)?;
        let store = unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd)? };
        for (key, expected) in [
            (RELAUNCH_COMMAND, format!("\"{}\"", exe.display())),
            (RELAUNCH_ICON, format!("\"{}\",-32512", exe.display())),
            (RELAUNCH_NAME, "project_alpha".into()),
            (APP_ID, app_id.into()),
        ] {
            let value = unsafe { store.GetValue(&key)? };
            let variant = unsafe { &value.Anonymous.Anonymous };
            assert_eq!(variant.vt, VT_LPWSTR);
            assert_eq!(unsafe { variant.Anonymous.pwszVal.to_string()? }, expected);
        }
        // Standard path without commas must write unquoted `<exe>,-32512` for Windows Shell.
        let plain_exe = Path::new(r"C:\Program Files\project_alpha\project_alpha.exe");
        assign(hwnd, app_id, "project_alpha", plain_exe, 32512)?;
        let plain_icon = unsafe { store.GetValue(&RELAUNCH_ICON)? };
        assert_eq!(
            unsafe { plain_icon.Anonymous.Anonymous.Anonymous.pwszVal.to_string()? },
            format!("{},-32512", plain_exe.display())
        );
        clear(hwnd);
        for key in [RELAUNCH_COMMAND, RELAUNCH_ICON, RELAUNCH_NAME, APP_ID] {
            let value = unsafe { store.GetValue(&key)? };
            assert_eq!(unsafe { value.Anonymous.Anonymous.vt }, VT_EMPTY);
        }
        set_capture_protection(hwnd, 1)?;
        set_capture_protection(hwnd, 2)?;
        set_capture_protection(hwnd, 0)?;
        assert_eq!(compute_mute_transition(false, false, false, true), (true, false, Some(true)));
        assert_eq!(compute_mute_transition(true, false, true, false), (false, false, Some(false)));
        assert_eq!(compute_mute_transition(false, false, true, true), (true, true, None));
        assert_eq!(compute_mute_transition(true, true, true, false), (false, false, None));
        assert_eq!(parse_apps_use_light_theme(0), Some(false));
        assert_eq!(parse_apps_use_light_theme(1), Some(true));
        assert_eq!(parse_apps_use_light_theme(2), None);
        assert_eq!(parse_apps_use_light_theme(u32::MAX), None);
        assert_eq!(parse_dwm_accent_abgr(0xffd47800).as_deref(), Some("#0078d4"));
        assert_eq!(parse_dwm_colorization_argb(0xc40078d4).as_deref(), Some("#0078d4"));
        assert_eq!(parse_dwm_accent_abgr(0x00d47800), None);
        assert_eq!(parse_dwm_accent_abgr(0x00000000), None);
        assert_eq!(parse_dwm_accent_abgr(0xff101010), None);
        assert_eq!(parse_dwm_colorization_argb(0x000078d4), None);
        assert_eq!(parse_dwm_colorization_argb(0xff080808), None);
        Ok(())
    }

    #[test]
    fn parses_utf16_multi_sz_and_locale_names_strictly() {
        fn encode_multi_sz(items: &[&str]) -> Vec<u16> {
            let mut out = Vec::new();
            for item in items {
                out.extend(item.encode_utf16());
                out.push(0);
            }
            if items.is_empty() {
                out.push(0);
            }
            out.push(0);
            out
        }

        // Empty list
        assert_eq!(parse_utf16_multi_sz_locales(&[0, 0], 0), Some(Vec::new()));
        assert_eq!(parse_utf16_multi_sz_locales(&[0], 0), None);
        assert_eq!(parse_utf16_multi_sz_locales(&[0, 0, 0], 0), None);

        // Priority order, `_` -> `-` normalization, case-insensitive deduplication
        let buf = encode_multi_sz(&["ru_RU", "RU-ru", "el-GR", "zh-Hant-TW"]);
        assert_eq!(
            parse_utf16_multi_sz_locales(&buf, 4),
            Some(vec![
                "ru-RU".to_owned(),
                "el-GR".to_owned(),
                "zh-Hant-TW".to_owned(),
            ])
        );

        // Count mismatch, missing double NUL, and embedded double NUL are rejected
        assert_eq!(parse_utf16_multi_sz_locales(&buf, 3), None);
        assert_eq!(parse_utf16_multi_sz_locales(&buf[..buf.len() - 1], 4), None);
        let mut embedded = encode_multi_sz(&["ru-RU"]);
        embedded.extend(encode_multi_sz(&["en-US"]));
        assert_eq!(parse_utf16_multi_sz_locales(&embedded, 2), None);

        // Invalid UTF-16 lone surrogate rejected strictly (no lossy U+FFFD replacement)
        let bad_surrogate = [b'r' as u16, 0xD800, 0, 0];
        assert_eq!(parse_utf16_multi_sz_locales(&bad_surrogate, 1), None);

        // Oversized (>128) or malformed tag is skipped without losing subsequent valid tags
        let huge = format!("en-{}", "a".repeat(130));
        let mixed = encode_multi_sz(&[&huge, "123-bad", "en--US", "uk-UA"]);
        assert_eq!(
            parse_utf16_multi_sz_locales(&mixed, 4),
            Some(vec!["uk-UA".to_owned()])
        );

        // Capped at MAX_SYSTEM_LOCALE_TAGS (16)
        let many: Vec<String> = (0..24).map(|i| format!("en-r{i:02}")).collect();
        let many_refs: Vec<&str> = many.iter().map(String::as_str).collect();
        let many_buf = encode_multi_sz(&many_refs);
        let parsed = parse_utf16_multi_sz_locales(&many_buf, 24).unwrap();
        assert_eq!(parsed.len(), MAX_SYSTEM_LOCALE_TAGS);
        assert_eq!(parsed[0], "en-r00");
        assert_eq!(parsed[15], "en-r15");

        // Single locale name helper
        let ok_single: Vec<u16> = "ru_RU\0".encode_utf16().collect();
        assert_eq!(parse_utf16_locale_name(&ok_single).as_deref(), Some("ru-RU"));
        assert_eq!(parse_utf16_locale_name(&[b'r' as u16, b'u' as u16]), None);
        assert_eq!(parse_utf16_locale_name(&[b'r' as u16, 0, b'u' as u16, 0]), None);
        assert_eq!(parse_utf16_locale_name(&[0xD800, 0]), None);
        assert_eq!(parse_utf16_locale_name(&[0]), None);

        // Live Windows call succeeds within bounds
        let (live_langs, live_source) = windows_system_locale();
        assert!(matches!(
            live_source,
            "windows-ui" | "windows-locale" | "unavailable"
        ));
        assert!(live_langs.len() <= MAX_SYSTEM_LOCALE_TAGS);
        if live_source != "unavailable" {
            assert!(!live_langs.is_empty());
        }
    }
}

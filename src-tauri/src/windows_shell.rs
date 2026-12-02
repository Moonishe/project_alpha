use std::path::Path;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};
use windows::{
    Win32::{
        Foundation::{HWND, PROPERTYKEY},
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
            PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow},
            SHStrDupW,
        },
        UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_MONITOR, WDA_NONE,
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

pub fn assign(hwnd: HWND, app_id: &str, name: &str, exe: &Path, icon_id: u16) -> Result<()> {
    let store = unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd)? };
    let command = format!("\"{}\"", exe.display());
    let icon = format!("{command},-{icon_id}");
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

pub fn clear(hwnd: HWND) {
    if let Ok(store) = unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd) } {
        clear_properties(&store);
    }
}

/// Applies Win32 screen-capture protection to a top-level HWND:
/// `0` = normal (`WDA_NONE`), `1` = black in capture (`WDA_MONITOR`),
/// `2` = hidden from capture (`WDA_EXCLUDEFROMCAPTURE`, falling back to `WDA_MONITOR`).
pub fn set_capture_protection(hwnd: HWND, mode: u8) -> Result<()> {
    let affinity = match mode {
        1 => WDA_MONITOR,
        2 => WDA_EXCLUDEFROMCAPTURE,
        _ => WDA_NONE,
    };
    let res = unsafe { SetWindowDisplayAffinity(hwnd, affinity) };
    if res.is_err() && mode == 2 {
        return unsafe { SetWindowDisplayAffinity(hwnd, WDA_MONITOR) };
    }
    res
}

static RECORDING_MUTE_LOCK: Mutex<()> = Mutex::new(());
static RECORDING_MUTE_APPLIED: AtomicBool = AtomicBool::new(false);
static SYSTEM_WAS_MUTED: AtomicBool = AtomicBool::new(false);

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
    let Ok(_guard) = RECORDING_MUTE_LOCK.lock() else {
        return;
    };
    let already_applied = RECORDING_MUTE_APPLIED.load(Ordering::SeqCst);
    let system_was_muted = SYSTEM_WAS_MUTED.load(Ordering::SeqCst);
    if !muted && !already_applied {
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

    let Ok(enumerator) = (unsafe {
        CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
    }) else {
        return;
    };
    let Ok(device) = (unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) }) else {
        return;
    };
    let Ok(volume) = (unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) }) else {
        return;
    };
    let current_hw_muted = unsafe { volume.GetMute() }.map(|b| b.as_bool()).unwrap_or(false);
    let (next_applied, next_was_muted, action) =
        compute_mute_transition(already_applied, system_was_muted, current_hw_muted, muted);
    if let Some(target_mute) = action {
        if unsafe { volume.SetMute(target_mute, std::ptr::null()) }.is_err() {
            return;
        }
    }
    RECORDING_MUTE_APPLIED.store(next_applied, Ordering::SeqCst);
    SYSTEM_WAS_MUTED.store(next_was_muted, Ordering::SeqCst);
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
                w!("kyus shell test"),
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
        let app_id = "app.kyus.shell-test";
        let exe = Path::new(r"C:\Program Files\kyus, Desktop\kyus-native.exe");
        assign(hwnd, app_id, "kyus", exe, 32512)?;
        let store = unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd)? };
        for (key, expected) in [
            (RELAUNCH_COMMAND, format!("\"{}\"", exe.display())),
            (RELAUNCH_ICON, format!("\"{}\",-32512", exe.display())),
            (RELAUNCH_NAME, "kyus".into()),
            (APP_ID, app_id.into()),
        ] {
            let value = unsafe { store.GetValue(&key)? };
            let variant = unsafe { &value.Anonymous.Anonymous };
            assert_eq!(variant.vt, VT_LPWSTR);
            assert_eq!(unsafe { variant.Anonymous.pwszVal.to_string()? }, expected);
        }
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
        Ok(())
    }
}

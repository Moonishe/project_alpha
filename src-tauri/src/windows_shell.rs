use std::path::Path;
use std::sync::Mutex;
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
    }
    *recording = next;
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

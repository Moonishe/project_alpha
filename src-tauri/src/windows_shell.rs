use std::path::Path;
use windows::{
    Win32::{
        Foundation::{HWND, PROPERTYKEY},
        System::{Com::StructuredStorage::PROPVARIANT, Variant::VT_LPWSTR},
        UI::Shell::{
            PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow},
            SHStrDupW,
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
        Ok(())
    }
}

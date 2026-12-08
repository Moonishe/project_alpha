fn main() {
    // The manifest is embedded by the linker instead of by tauri-build, so
    // test binaries get it too; without it they fail to start
    // (STATUS_ENTRYPOINT_NOT_FOUND) once Windows notifications are linked.
    // tauri-build must NOT add its own default manifest on top — two manifests
    // make the GNU linker fail with ".rsrc merge failure: multiple non-default
    // manifests". Both toolchains below embed exactly one via the linker.
    let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
    let target_os = std::env::var("CARGO_CFG_TARGET_OS");
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV");
    if target_os.as_deref() == Ok("windows") {
        // tauri-build reads the ICO into the PE resource but only watches the config.
        println!("cargo:rerun-if-changed=icons/system/icon.ico");
    }
    if target_os.as_deref() == Ok("windows") && target_env.as_deref() == Ok("msvc") {
        let dir = std::env::var("CARGO_MANIFEST_DIR").expect("set by cargo");
        let manifest = std::path::Path::new(&dir).join("app-manifest.xml");
        println!("cargo:rerun-if-changed=app-manifest.xml");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    } else if target_os.as_deref() == Ok("windows") && target_env.as_deref() == Ok("gnu") {
        // `gnu` also matches Linux: windres is Windows-only, so the OS check
        // above is what keeps Linux CI/release builds from running it.
        // The gnu toolchain has no /MANIFEST linker flag: windres compiles
        // the manifest into a .o next to the build script's output, and the
        // linker folds it in. Without it the same ENTRYPOINT failure as
        // above, because comctl32 loads as v5 without a manifest.
        let dir = std::env::var("CARGO_MANIFEST_DIR").expect("set by cargo");
        let out_dir = std::env::var("OUT_DIR").expect("set by cargo");
        let manifest = std::path::Path::new(&dir).join("app-manifest.xml");
        println!("cargo:rerun-if-changed=app-manifest.xml");
        let object = std::path::Path::new(&out_dir).join("manifest.o");
        // windres speaks .rc, not raw XML: one `1 24 "file"` line. The type
        // must be the NUMBER 24 (RT_MANIFEST): writing the name as a word
        // makes windres store a string type, which the Windows loader never
        // looks up, and comctl32 v5 gets loaded all the same. Backslashes
        // are doubled: \t \f and friends are escapes in .rc.
        let rc_file = std::path::Path::new(&out_dir).join("manifest.rc");
        let quoted = manifest.display().to_string().replace('\\', "\\\\");
        std::fs::write(&rc_file, format!("1 24 \"{quoted}\"\n"))
            .expect("write manifest.rc");
        let rc = std::process::Command::new("windres")
            .arg("--input")
            .arg(&rc_file)
            .arg("--output")
            .arg(&object)
            .args(["--output-format=coff"])
            .status()
            .expect("windres is required on the gnu toolchain");
        if !rc.success() {
            panic!("windres failed to compile the app manifest");
        }
        // The manifest object is linked into every binary that needs it
        // (lib, bin, test): each gets exactly one manifest, so no merge
        // conflict, and the test binaries start too.
        println!("cargo:rustc-link-arg={}", object.display());
        // MinGW's ld dies on cdylib exports above 65535 ordinals (symphonia's
        // many formats push us past that). Exclude all symbols from automatic
        // export only for the DLL: its public surface is the Tauri entry
        // point, so Rust internals stay private.
        println!("cargo:rustc-link-arg-cdylib=-Wl,--exclude-all-symbols");
    }
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("tauri build step failed");
}

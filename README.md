<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="120" alt="project_alpha logo">

# project_alpha

**A Telegram desktop client that fits in 70 MB of RAM.**<br>
Rust talks MTProto directly, the window is the system WebView. No TDLib, no Electron, no Qt.

[![Ellada Ecosystem](https://img.shields.io/badge/Ellada-α_0.0.0.1_«Исток»-7ba7f0?style=flat-square)](https://github.com/Moonishe/Ellada) [![License: MIT](https://img.shields.io/badge/license-MIT-2a8cf0?style=flat-square)](LICENSE) [![Rust](https://img.shields.io/badge/Rust-grammers-dea584?style=flat-square&logo=rust&logoColor=white)](https://codeberg.org/Lonami/grammers) [![Tauri 2](https://img.shields.io/badge/Tauri-2-24c8db?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app) [![Svelte 5](https://img.shields.io/badge/Svelte-5-ff3e00?style=flat-square&logo=svelte&logoColor=white)](https://svelte.dev) [![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078d4?style=flat-square)](#build-from-source)

Part of the **[Ellada (Ἑλλάς)](https://github.com/Moonishe/Ellada)** Fluid Liquid Glass desktop ecosystem · *Olympiad I · Hecatombaeon (`Ὀλυμπιὰς Αʹ · Ἑκατομβαιών`)*

**English** · [Русский](README.ru.md)

<br>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/light.webp">
  <img src="docs/screenshots/chat.webp" alt="project_alpha: chat list and a conversation">
</picture>

</div>

## Why

Official desktop clients keep a lot in memory: a big media cache, a whole UI
toolkit, sometimes a bundled browser. project_alpha keeps only what is on screen.
The network and the database live in a small Rust process; the interface is a
plain Svelte page drawn by the WebView your OS already has. Close the window
and the WebView is destroyed: project_alpha keeps receiving messages from the tray
for about 5 MB. Every additional online account costs about 2–4 MB — no
extra WebView appears.

By default every account stays online and rings from the tray. An optional
«Экономия памяти» toggle (`lazyAccounts`, off by default) keeps only the active
account fully connected. Inactive accounts hold no live connection: their unread
counters are recomputed from the local cache about once a minute, and new
messages or tray notifications arrive only once the account is connected again.
An in-flight send started just before switching accounts may not complete.
The setting is saved and applied on the next app launch; closing to the tray
does not restart the process. Enable it only if you prefer the smaller footprint
over always-on badges.

<div align="center">
  <img src="docs/memory.svg" width="680" alt="Memory use: 71 MB with the window open, 55 MB minimized, 5 MB in the tray, 4 MB when started with the system">
</div>

The executable is about 7 MB. The live figure is always in the window title.

## Features

<table>
<tr>
<td width="50%" valign="top">

**💬 Chats**
- Chat folders as tabs, Archive, pinned chats
- Search across chats and inside one (Ctrl+F)
- Mute, mark read/unread, archive, clear, leave
- Drafts per chat, contacts
- Resizable list, down to avatars only

</td>
<td width="50%" valign="top">

**✉️ Messages**
- Formatting: bold, italic, code, spoilers, quotes
- Type `**bold**`, `__italic__`, `||spoiler||` to format
- Replies, editing, forwarding, deleting, pinning
- Record voice messages right in the composer
- Reactions, read ticks, "typing…" status
- Multi-select, an "unread messages" divider

</td>
</tr>
<tr>
<td valign="top">

**🖼️ Media & Privacy**
- Photos, albums, video, voice, round videos and audio with smooth crossfade
- Lossless JPEG/PNG/WebP EXIF/GPS/XMP metadata stripper on send + cached header inspector
- GIFs and video stickers loop while on screen; Stories viewer with safe read-receipt timing
- Send files by button, Ctrl+V or drag and drop; parallel downloads with unified liquid sheen
- Ghost Mode (3-column compact controls), Anti-Delete, and DPAPI-hardened passcode lock

</td>
<td valign="top">

**🖥️ Desktop & Fluid Liquid Glass 2.0**
- OKLCH Adaptive Gradient 2.0 (WCAG ≥ 4.5:1), Hellas icon pack, Greek-morph welcome & typing
- Several accounts, all online, unread badges, owed-reply rings, and tray mode (~5 MB RAM)
- Right-click **Commands (Wiki / GitHub)** & interactive glass `lookup-card` (`.wiki` / `.gh`) over your proxy
- Signed Tauri v2 updates in the sidebar (`AlphaLiquidEmblem`) + offline «What's New» modal
- Light and dark themes, Glass Color Picker, and full `reduced-motion` / `eco` / `bg-idle` parity

</td>
</tr>
</table>

<div align="center">
<table>
<tr>
<td><img src="docs/screenshots/context.webp" alt="Fluid Liquid Glass message menu with reactions"></td>
<td><img src="docs/screenshots/lookup.webp" alt="Interactive Liquid Glass Wikipedia / GitHub lookup bar"></td>
</tr>
<tr>
<td><img src="docs/screenshots/settings.webp" alt="Compact Ghost Mode & Privacy settings"></td>
<td><img src="docs/screenshots/light.webp" alt="Light theme with Fluid Liquid Glass surfaces"></td>
</tr>
</table>
</div>

**Not yet:** animated (Lottie) stickers, voice/video calls, secret chats.

## Getting started

Sign in by scanning the QR code with your Telegram app (Settings → Devices →
Link Desktop Device) — or fall back to the phone-number flow. No `api_id` /
`api_hash` needed: the well-known Telegram Desktop keys are embedded. Prefer
your own? Enter them once via "Сменить ключи API" on the login screen.

The keys and the session are stored only on your computer and are sent nowhere
except Telegram's servers.

## Build from source

You need [Rust](https://rustup.rs), Node.js 22+ and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```sh
npm install
npm run tauri dev      # run with hot reload
npm run tauri build    # release build
```

<details>
<summary><b>Checks, demo mode and project layout</b></summary>

<br>

```sh
npm run check                            # Svelte / TypeScript
cd src-tauri && cargo test               # unit tests
cd src-tauri && cargo test -- --ignored  # also talks to Telegram's servers
```

**Demo mode** uses sample data and works without signing in to Telegram.
Run `npm run dev` and open the [chat](http://localhost:1420/demo/), the
[left menu](http://localhost:1420/demo/?scene=menu) or one of these profiles.

- In [Anna’s profile](http://localhost:1420/demo/?scene=profile&peer=1001), open
  the photo, use the arrow keys and click the backdrop to close it. Select the
  first gift, click the sender’s name and go back to return to the open gift.
- In the [group](http://localhost:1420/demo/?scene=profile&peer=1002) or
  [channel](http://localhost:1420/demo/?scene=profile&peer=-1001004), click the
  pulse icon on the right, select a colored day and jump to the chat. The app
  counts messages available on this device over the past 365 days.

Select a scene with `?scene=chat|context|menu|light|contacts|typing|list|profile`.
Append `&theme=light` for light mode or `&glass=off` to test without blur.
The app build excludes demo mode.

```
src/                 Svelte 5 frontend (no SvelteKit, no UI kit)
demo/                demo mode: the interface on made-up data
src-tauri/src/
  tg.rs              connection lifecycle and login state machine
  chats.rs           dialogs, history, profiles, folders, media downloads
  actions.rs         menus: pin, archive, react, edit, forward, delete,
                     send files, search, contacts
  updates.rs         live updates, notifications, the event stream
  markup.rs          **bold** / __italic__ shortcuts to message entities
  media.rs           what an attachment is and which thumbnail to fetch
  store/             local SQLite: the session and the chat cache
  tray.rs            tray icon; closing the window destroys the WebView
  webview.rs         low WebView2 memory target while minimized
  mem.rs             process-tree memory measurement (window title)
```

</details>

## Privacy features

The client includes opt-in privacy features:
ghost mode (read receipts and typing status are not sent), keeping messages
deleted for everyone and keeping self-destructing media. These features
violate the [API Terms of Service](https://core.telegram.org/api/terms) and
can lead to an account ban; each is off by default and enabled in
Settings → Приватность. Sponsored messages are never requested in this
client. The project stays under the original [MIT license](LICENSE),
crediting Timon2306.

## License

[MIT](LICENSE) © Timon2306

Use, change and share project_alpha freely, including in your own projects. The one
condition: keep the copyright notice from [LICENSE](LICENSE), crediting
Timon2306, in every copy and every project based on this code.

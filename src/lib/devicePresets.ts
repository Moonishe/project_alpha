export const DEVICE_PRESETS = [
  { id: "default", label: "По умолчанию", deviceModel: "", systemVersion: "", appVersion: "" },
  {
    id: "iphone17pm",
    label: "iPhone 17 Pro Max (iOS 26)",
    deviceModel: "iPhone 17 Pro Max",
    systemVersion: "iOS 26.0",
    appVersion: "11.9",
  },
  {
    id: "iphone16pm",
    label: "iPhone 16 Pro Max (iOS 18.4)",
    deviceModel: "iPhone 16 Pro Max",
    systemVersion: "iOS 18.4",
    appVersion: "11.9",
  },
  {
    id: "ipadprom4",
    label: "iPad Pro M4 (iPadOS 18.4)",
    deviceModel: "iPad Pro (M4)",
    systemVersion: "iPadOS 18.4",
    appVersion: "11.9",
  },
  {
    id: "s25u",
    label: "Samsung Galaxy S25 Ultra (Android 15)",
    deviceModel: "Samsung Galaxy S25 Ultra",
    systemVersion: "SDK 35",
    appVersion: "11.9.0",
  },
  {
    id: "s24u",
    label: "Samsung Galaxy S24 Ultra (Android 15)",
    deviceModel: "Samsung Galaxy S24 Ultra",
    systemVersion: "SDK 35",
    appVersion: "11.9.0",
  },
  {
    id: "pixel9p",
    label: "Google Pixel 9 Pro (Android 15)",
    deviceModel: "Google Pixel 9 Pro",
    systemVersion: "SDK 35",
    appVersion: "11.9.0",
  },
  {
    id: "xiaomi15u",
    label: "Xiaomi 15 Ultra (HyperOS 2)",
    deviceModel: "Xiaomi 15 Ultra",
    systemVersion: "SDK 35",
    appVersion: "11.9.0",
  },
  {
    id: "oneplus13",
    label: "OnePlus 13 (OxygenOS 15)",
    deviceModel: "OnePlus 13",
    systemVersion: "SDK 35",
    appVersion: "11.9.0",
  },
  {
    id: "nothing3",
    label: "Nothing Phone (3) (Android 15)",
    deviceModel: "Nothing Phone (3)",
    systemVersion: "SDK 35",
    appVersion: "11.9.0",
  },
  {
    id: "mbpm4",
    label: "MacBook Pro M4 (macOS 15.4)",
    deviceModel: "MacBook Pro (M4)",
    systemVersion: "macOS 15.4",
    appVersion: "11.9",
  },
  {
    id: "win11",
    label: "Windows 11 (Telegram Desktop 5.13)",
    deviceModel: "PC 64bit",
    systemVersion: "Windows 11",
    appVersion: "5.13.1",
  },
  {
    id: "linux_arch",
    label: "Linux Desktop (Arch x86_64)",
    deviceModel: "PC 64bit",
    systemVersion: "Linux Arch x86_64",
    appVersion: "5.13.1",
  },
  {
    id: "steamdeck",
    label: "Steam Deck (SteamOS)",
    deviceModel: "Steam Deck",
    systemVersion: "SteamOS 3.6",
    appVersion: "5.13.1",
  },
] as const;

export type SettingsTab =
  | "privacy"
  | "appearance"
  | "interface"
  | "tools"
  | "memory"
  | "account";

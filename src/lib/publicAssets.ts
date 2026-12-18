import { invoke } from "@tauri-apps/api/core";

/** Fixed public assets downloaded by Rust through the app's shared network policy. */
export function fetchTrackingFilterText(): Promise<string> {
  return invoke<string>("fetch_tracking_filter");
}

export function fetchExteraProfilesText(): Promise<string> {
  return invoke<string>("fetch_extera_profiles");
}
